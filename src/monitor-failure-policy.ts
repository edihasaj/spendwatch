/**
 * Failure cadence and privacy-safe classification for the dashboard's capacity monitor.
 *
 * The monitor runs on a timer for the life of the server, so one persistent failure used to
 * produce a `spendwatch.monitor.failure` report and a stderr line on every tick: at the
 * 15-second default, roughly 5,700 reports a day for a single fault. Only native SQLite
 * contention was ever throttled, and it throttled to permanent silence.
 *
 * The policy here is per episode — the run of failing ticks between two known successful
 * ticks — and per stage: the first failure of a stage earns one report, repeats of that
 * stage stay quiet, and the still-failing episode says so once per `reminderMs`. Nothing is
 * ever permanently silenced while it is actually failing, and a successful tick resets the
 * whole thing.
 *
 * The episode reset alone does not bound the traffic, because the monitor polls every 15
 * seconds and real contention flaps: one lucky tick between two failing bursts ended the
 * episode and re-armed the first report, so a single sustained fault earned a fresh escalation
 * every eighth poll — about 720 reports a day for one `55P03`, which is what turned
 * `spendwatch.monitor.failure` into 6,191 events. A report is therefore also rate bound per
 * stage and category across episodes: the same failure identity cannot report again until
 * `reminderMs` has passed, whether or not a successful tick separated the two bursts. Nothing
 * is ever permanently silenced — once the window closes, the next failing burst reports.
 *
 * It owns no database and retries nothing: the server keeps issuing the same statements on
 * the next tick, a failed statement is still never replayed, and the managed store still
 * reopens on its next call (`ReconnectingPushStore`).
 *
 * Raw error text never leaves this module. Messages name file paths, endpoints and bound
 * values, so classification matches them against fixed patterns and discards them; what is
 * reported is a stage, a category from a closed list, and an optional exact SQLSTATE or
 * errno name.
 */
import { ManagedDatabaseError, ManagedWriterDeferredError } from "./managed/libpq";

/** The fixed stages of one monitor tick. A failure is attributed to exactly one. */
export type MonitorStage = "load-capacity" | "observe" | "pending-deliveries";

/** Closed vocabulary. Nothing outside this set can be reported or logged. */
export type MonitorFailureCategory =
  | "sqlite-busy"
  | "sqlite-corrupt"
  | "sqlite-schema"
  | "sqlite-error"
  | "managed-transport"
  | "managed-timeout"
  | "managed-lock-contention"
  | "managed-writer-deferred"
  | "managed-server"
  | "parse"
  | "filesystem"
  | "error";

/** Consecutive contended polls before the condition is treated as sustained. */
export const CONTENTION_ESCALATION_THRESHOLD = 4;
/**
 * Lost connections inside one `reminderMs` that count as an outage even when good polls separate
 * them: a link that drops three polls out of four never reaches the consecutive threshold.
 */
export const LOST_CONNECTION_WINDOW_LIMIT = 10;
/** One reminder per episode per this interval, for as long as the episode lasts. */
export const MONITOR_REMINDER_MS = 30 * 60_000;

/** PostgreSQL's `lock_not_available`: the statement gave up on a lock instead of waiting. */
export const LOCK_CONTENTION_SQLSTATE = "55P03";
/** Statement cancelled by a bounded wait, rather than lost with the socket. */
const TIMEOUT_SQLSTATE = "57014";
/** The codes the managed transport raises when the socket itself is the problem. */
const TRANSPORT_SQLSTATES = new Set(["08001", "08003", "08006"]);
/** Exact SQLSTATE shape, so a driver's free text can never become a reported code. */
const SQLSTATE = /^[0-9A-Z]{5}$/;
/** Fixed errno names only: an unrecognized `code` property reports as plain `error`. */
const ERRNO_NAMES = new Set([
  "ENOENT", "EACCES", "EPERM", "EISDIR", "ENOTDIR", "EMFILE", "ENOSPC", "EROFS", "EBADF", "ELOOP",
]);

function exact(value: unknown, allowed: Set<string>): string | undefined {
  if (typeof value !== "string") return undefined;
  const upper = value.toUpperCase();
  return allowed.has(upper) ? upper : undefined;
}

/**
 * An exact five-character SQLSTATE, compared in its canonical uppercase form so a driver
 * that reports `55p03` still classifies. Anything that is not exactly that shape is not a
 * code we are willing to print or report.
 */
export function normalizeSqlstate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const upper = value.toUpperCase();
  return SQLSTATE.test(upper) ? upper : undefined;
}

function isSqliteBusy(error: unknown): boolean {
  return error instanceof Error && error.name === "SQLiteError" &&
    /(?:database is locked|database is busy)/iu.test(error.message);
}

/**
 * A declined writer try-lock is known before BEGIN. A PostgreSQL 55P03 raised by a
 * statement carries no such attribution, so keep its category distinct.
 */

export interface ClassifiedMonitorError {
  category: MonitorFailureCategory;
  /** Exact SQLSTATE for a managed failure, errno name for a filesystem one. */
  code?: string;
  /** Another writer holds the database: expected, gated, not reported on the first poll. */
  contention: boolean;
}

/**
 * Maps an error onto the closed vocabulary. `error.message` is read for these fixed patterns
 * only and is never returned, stored, printed or reported.
 */
export function classifyMonitorError(error: unknown): ClassifiedMonitorError {
  if (error instanceof ManagedDatabaseError) {
    const code = normalizeSqlstate(error.code);
    if (error instanceof ManagedWriterDeferredError) {
      return { category: "managed-writer-deferred", code, contention: true };
    }
    if (code === LOCK_CONTENTION_SQLSTATE) return { category: "managed-lock-contention", code, contention: true };
    if (code === TIMEOUT_SQLSTATE) return { category: "managed-timeout", code, contention: false };
    if (error.transport || (code !== undefined && TRANSPORT_SQLSTATES.has(code))) {
      return { category: "managed-transport", code, contention: false };
    }
    return { category: "managed-server", code, contention: false };
  }
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : "";
  if (name === "SQLiteError") {
    if (isSqliteBusy(error)) return { category: "sqlite-busy", contention: true };
    if (/file is not a database|file is encrypted/iu.test(message)) {
      return { category: "sqlite-corrupt", contention: false };
    }
    if (/no such (?:table|column|view)|has no column named/iu.test(message)) {
      return { category: "sqlite-schema", contention: false };
    }
    return { category: "sqlite-error", contention: false };
  }
  if (name === "SyntaxError") return { category: "parse", contention: false };
  const errno = exact((error as { code?: unknown } | undefined)?.code, ERRNO_NAMES);
  if (errno) return { category: "filesystem", code: errno, contention: false };
  return { category: "error", contention: false };
}

/**
 * The managed layer itself affirmed that the connection was lost or never answered, so nothing
 * says the archive or the statement is at fault. One dropped connection heals on the next tick;
 * only a run of them is an outage. A 57014 raised by the server is a slow statement, carries no
 * `transient` mark and still reports at once.
 */
function isLostConnection(error: unknown): boolean {
  return error instanceof ManagedDatabaseError && error.transport && error.transient;
}

export interface MonitorFailureDecision {
  stage: MonitorStage;
  category: MonitorFailureCategory;
  code?: string;
  contention: boolean;
  /** Send one telemetry event. */
  report: boolean;
  /** A report was due, but this stage and category already reported inside `reminderMs`. */
  throttled: boolean;
  /** Write the privacy-safe line: a first failure, a sustained escalation, or a reminder. */
  log: boolean;
  /** This report is the periodic reminder for an already-reported stage. */
  reminder: boolean;
  /** This contention run just crossed `CONTENTION_ESCALATION_THRESHOLD` polls. */
  escalated: boolean;
  /** Ticks this stage has failed in during the episode. */
  attempts: number;
  consecutiveContention: number;
  episodeFailures: number;
  episodeReports: number;
}

export interface MonitorFailurePolicyOptions {
  now?: () => number;
  reminderMs?: number;
}

interface StageState {
  attempts: number;
  reported: boolean;
  /** Per stage: a run of contended polls in this stage, clamped at the threshold. */
  consecutiveContention: number;
  /**
   * This stage has reached the contention threshold during the episode. The crossing itself is
   * a one-off event, so a burst that crossed while rate throttled must still be allowed to
   * report once the window closes; without this latch it would be silenced for good.
   */
  escalatedOnce: boolean;
}

/**
 * Bounded by construction: one record per stage (three, always), counters, and one timestamp
 * — no signature table and no eviction. A successful tick clears all of it.
 */
export class MonitorFailurePolicy {
  private readonly now: () => number;
  private readonly reminderMs: number;
  private readonly stages = new Map<MonitorStage, StageState>();
  /**
   * When each stage and category last reached GlitchTip. Unlike `stages`, this survives
   * `succeeded()` on purpose: it is the only memory that separates one report from a flood.
   * Keyed by `stage:category`, so at most stages × categories entries can ever exist.
   */
  private readonly lastReportAtMs = new Map<string, number>();
  /** Recent lost connections per stage. Survives `succeeded()`; never longer than the limit. */
  private readonly lostAtMs = new Map<MonitorStage, number[]>();
  private startedAtMs?: number;
  private lastReminderAtMs?: number;
  private episodeFailures = 0;
  private episodeReports = 0;

  constructor(options: MonitorFailurePolicyOptions = {}) {
    this.now = options.now ?? Date.now;
    this.reminderMs = options.reminderMs ?? MONITOR_REMINDER_MS;
  }

  /** Records a failing tick in `stage` and says what is worth surfacing this time. */
  note(stage: MonitorStage, error: unknown): MonitorFailureDecision {
    const classified = classifyMonitorError(error);
    const now = this.now();
    if (this.startedAtMs === undefined) {
      this.startedAtMs = now;
      this.lastReminderAtMs = now;
    }
    this.episodeFailures++;

    // One gate for everything that heals by itself: another writer has it (native SQLite's
    // locked/busy, the managed backend's 55P03), or the connection was lost. Any other failure
    // breaks the run, as the old rule did.
    const lost = isLostConnection(error);
    const gated = classified.contention || lost;
    const state = this.stages.get(stage)
      ?? { attempts: 0, reported: false, consecutiveContention: 0, escalatedOnce: false };
    state.attempts++;
    this.stages.set(stage, state);

    // The contention run belongs to the stage: a later stage must still get its own first
    // report rather than inherit a count another stage already saturated.
    let escalated = false;
    if (gated) {
      const previous = state.consecutiveContention;
      const consecutive = Math.min(previous + 1, CONTENTION_ESCALATION_THRESHOLD);
      // Once, on the crossing — a run that stays locked must not report every later poll.
      escalated = consecutive === CONTENTION_ESCALATION_THRESHOLD && previous !== CONTENTION_ESCALATION_THRESHOLD;
      if (consecutive === CONTENTION_ESCALATION_THRESHOLD) state.escalatedOnce = true;
      state.consecutiveContention = consecutive;
      if (lost) {
        const recent = [...(this.lostAtMs.get(stage) ?? []), now]
          .filter((at) => now - at < this.reminderMs).slice(-LOST_CONNECTION_WINDOW_LIMIT);
        this.lostAtMs.set(stage, recent);
        if (recent.length === LOST_CONNECTION_WINDOW_LIMIT) state.escalatedOnce = true;
      }
    } else {
      state.consecutiveContention = 0; // mixed errors cannot be added up towards the fourth
    }

    // The first failure of a stage reports; a gated one waits for the fourth consecutive
    // poll, exactly as SQLite's `database is locked` always has.
    const first = !state.reported && (!gated || state.escalatedOnce);
    const reminder = !first && state.reported && now - (this.lastReminderAtMs ?? 0) >= this.reminderMs;
    // For gated failures only, the rate bound spans episode boundaries. Another writer releasing
    // the lock ends an episode without ending the fault, so a fault that flaps across a 15-second
    // poll re-earned its escalation every eighth poll. `state.reported` deliberately stays false
    // while throttled, so the report becomes due again the moment the window closes instead of
    // being swallowed for the rest of the episode. A genuine defect keeps the old contract: a
    // known-good tick in between means the next occurrence is a new fault and reports at once.
    const key = `${stage}:${classified.category}`;
    const lastReport = this.lastReportAtMs.get(key);
    const throttled = gated
      && lastReport !== undefined
      && now - lastReport < this.reminderMs;
    const report = (first || reminder) && !throttled;
    // The first contended poll says so in the log only: an operator sees the writer lock
    // arrive before the fourth poll decides whether it is sustained.
    const announce = gated && state.attempts === 1 && !escalated;
    if (report) {
      state.reported = true;
      if (gated) this.lastReportAtMs.set(key, now);
      this.episodeReports++;
      if (reminder) this.lastReminderAtMs = now;
    }

    return {
      stage,
      category: classified.category,
      ...(classified.code ? { code: classified.code } : {}),
      contention: classified.contention,
      report,
      throttled,
      log: report || escalated || announce,
      reminder,
      escalated,
      attempts: state.attempts,
      consecutiveContention: state.consecutiveContention,
      episodeFailures: this.episodeFailures,
      episodeReports: this.episodeReports,
    };
  }

  /** A tick that completed its own work ends the episode and restores every report. */
  succeeded(): void {
    this.stages.clear();
    this.startedAtMs = undefined;
    this.lastReminderAtMs = undefined;
    this.episodeFailures = 0;
    this.episodeReports = 0;
    // `lastReportAtMs` is kept on purpose: the cross-episode rate bound is the whole point.
    // `lostAtMs` is kept so that a flapping connection still adds up to an outage.
  }

  snapshot(): { episodeFailures: number; episodeReports: number } {
    return { episodeFailures: this.episodeFailures, episodeReports: this.episodeReports };
  }
}

/**
 * The operator-facing line for a decision, built only from its bounded fields — the raw
 * error, its paths, endpoints and values, cannot reach the log through here.
 */
export function monitorFailureLine(decision: MonitorFailureDecision): string {
  const identity = `${decision.category}${decision.code ? ` ${decision.code}` : ""}`;
  const parts = [`push monitor: capacity check failed at ${decision.stage} (${identity})`];
  if (decision.attempts > 1) parts.push(`attempt ${String(decision.attempts)}`);
  if (decision.consecutiveContention > 0) {
    parts.push(`${decision.contention ? "contention" : "lost connection"} ${String(decision.consecutiveContention)}/${String(CONTENTION_ESCALATION_THRESHOLD)}`);
  }
  parts.push(`${String(decision.episodeFailures)} failure(s) this episode`);
  parts.push(decision.reminder ? "still failing" : "retrying next poll");
  return parts.join("; ");
}
