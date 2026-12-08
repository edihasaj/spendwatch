// Whether an affirmatively transient archive failure is worth a report right now.
//
// Every CLI command is its own short-lived process, launched about once a minute by the
// supervisor, so process-local cadence cannot bound this event: each process saw its one
// failure as the first of an outage. A routine reconnect blip therefore produced a
// `spendwatch.cli.archive-unavailable` warning per run, and a long outage produced one per
// minute, which is the noise the managed layer just paid to classify as harmless.
//
// The count lives on disk under `SPENDWATCH_SERVER_ROOT` so it survives between processes.
// Failures accumulate; the third consecutive one reports, and a still-failing archive is
// reminded at most once per interval. Any command that completes clears the file, so a
// blip that recovers on its own never reports at all, while a sustained outage keeps
// reporting instead of going quiet.
//
// The state is only a report filter, never a decision about the failure itself: the CLI
// still writes its sanitized line and exits `EX_UNAVAILABLE` regardless. Without
// `SPENDWATCH_SERVER_ROOT` there is nowhere durable to count, so every failure reports
// exactly as it did before. Losing or corrupting the file resets the count, which can only
// cost an extra report, never suppress a real outage.
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Consecutive transient failures an outage must survive before it is worth reporting. */
export const ARCHIVE_OUTAGE_REPORT_THRESHOLD = 3;

/** Minimum spacing between reports while one outage continues. */
export const ARCHIVE_OUTAGE_REPORT_INTERVAL_MS = 30 * 60 * 1000;

/** What survives between CLI processes. */
export interface ArchiveOutageState {
  /** Transient failures seen since the last command that completed. */
  consecutive: number;
  /** When an outage was last reported, or null while nothing has been reported yet. */
  lastReportedAt: number | null;
}

const STATE_FILE = ".archive-outage.json";

function statePath(root: string): string {
  return join(root, STATE_FILE);
}

function isState(value: unknown): value is ArchiveOutageState {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  const consecutive = candidate.consecutive;
  const lastReportedAt = candidate.lastReportedAt;
  if (typeof consecutive !== "number" || !Number.isFinite(consecutive) || consecutive < 0) return false;
  if (lastReportedAt !== null && (typeof lastReportedAt !== "number" || !Number.isFinite(lastReportedAt))) return false;
  return true;
}

/** Missing, unreadable, corrupt or wrongly typed state is the same as having seen nothing. */
function readState(path: string): ArchiveOutageState {
  try {
    const stored = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!isState(stored)) return { consecutive: 0, lastReportedAt: null };
    return { consecutive: Math.floor(stored.consecutive), lastReportedAt: stored.lastReportedAt };
  } catch {
    return { consecutive: 0, lastReportedAt: null };
  }
}

/** Stage-then-rename, so a process killed mid-write cannot leave a half-written count. */
function writeState(path: string, state: ArchiveOutageState): void {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(state) + "\n", { mode: 0o600 });
    renameSync(temporary, path);
  } catch {
    // A report filter must never break the command it is filtering. The decision already
    // computed above still stands; the worst case is that the next process recounts.
    try { unlinkSync(temporary); } catch { /* Nothing of ours to remove. */ }
  }
}

/**
 * Record one transient archive failure and decide whether it is reportable: true from the
 * `ARCHIVE_OUTAGE_REPORT_THRESHOLD`th consecutive failure, then at most once per
 * `ARCHIVE_OUTAGE_REPORT_INTERVAL_MS` while the outage continues. With no
 * `SPENDWATCH_SERVER_ROOT` there is no durable count, so it reports every failure and
 * writes nothing. It never throws.
 */
export function recordArchiveFailure(
  root: string | undefined = process.env.SPENDWATCH_SERVER_ROOT,
  now: number = Date.now(),
): boolean {
  if (!root) return true;
  const path = statePath(root);
  const state = readState(path);
  const consecutive = state.consecutive + 1;
  const due = state.lastReportedAt === null || now - state.lastReportedAt >= ARCHIVE_OUTAGE_REPORT_INTERVAL_MS;
  const shouldReport = consecutive >= ARCHIVE_OUTAGE_REPORT_THRESHOLD && due;
  writeState(path, { consecutive, lastReportedAt: shouldReport ? now : state.lastReportedAt });
  return shouldReport;
}

/**
 * A command completed against the archive: the outage, if any, is over, so the next one has
 * to earn its report again from the beginning. Never throws.
 */
export function recordArchiveSuccess(root: string | undefined = process.env.SPENDWATCH_SERVER_ROOT): void {
  if (!root) return;
  try {
    const path = statePath(root);
    if (existsSync(path)) unlinkSync(path);
  } catch { /* A stale count only costs an early report on the next outage. */ }
}
