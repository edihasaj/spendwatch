// Reads the discovered sources into reports: the pass `report` and `watch` share, apart from the CLI.
import { basename } from "node:path";
import { Aggregator, type Report } from "./aggregate";
import { MonthlyAggregator } from "./monthly";
import { rollingDays, type Period } from "./periods";
import { primaryPeriod } from "./report-window";
import { IncrementalReader, type Absent } from "./scan";
import { discover, pollOrder, type SkippedFile, type SourceFile, type SourceStatus } from "./sources";
import { jobFailureLine } from "./job-log";

/** The part of the command line that decides what is read and what is kept. */
export interface BuildOptions {
  agents?: Set<string>;
  project?: string;
  account?: string;
  top: number;
  /** Read a divergent Codex rollout from its longest copy rather than failing the whole build. */
  tolerateDivergentCopies?: boolean;
}

type Sink = Aggregator | MonthlyAggregator;

/** Where one source's files are read and what they add up to. */
interface Slot {
  reader: IncrementalReader;
  sink: Sink;
  status: SourceStatus;
}

function newSlot(status: SourceStatus, periods: Period[]): Slot {
  const sink: Sink = periods.length === 1 && !periods[0]!.month
    ? new Aggregator(periods[0])
    : new MonthlyAggregator(periods);
  return { reader: new IncrementalReader(sink), sink, status };
}

export interface Built {
  statuses: SourceStatus[];
  readers: Map<string, Slot>;
  /** Reads the rollouts a filter leaves out, for their gateway claims only; it reports nothing. */
  claims: IncrementalReader;
  periods: Period[];
  /** Files skipped during this read (unreadable, truncated or malformed); see SourceStatus.skipped. */
  skipped: SkippedFile[];
}

/**
 * Records a rollout that could not be read and logs it once: watch mode reads the same file on
 * every poll, and a file that stays broken should not repeat its line each time.
 */
function reportSkipped(built: Built, file: SourceFile, error: unknown): void {
  // Only a rollout is one file among thousands. Any other source (a ledger, a database) holds all its
  // calls in one place, so reading on without it would report a wrong total as if it were complete.
  if (!basename(file.path).startsWith("rollout-")) throw error;
  const reason = error instanceof Error ? error.message : String(error);
  if (built.skipped.some((s) => s.path === file.path && s.reason === reason)) return;
  built.skipped.push({ path: file.path, reason });
  console.error(jobFailureLine({
    provider: file.source, account: file.account, step: `read rollout file ${basename(file.path)}`, error,
  }));
}

/**
 * The window `watch` reads: the last `days` days, and everything written while it runs. A window that ended when
 * the command started would drop every line the agents write afterwards, which is all `watch` is for.
 */
export function watchPeriod(nowMs: number, days: number): Period {
  return { ...rollingDays(nowMs, days), to: Number.POSITIVE_INFINITY };
}

export function matchesProject(project: string, filter?: string): boolean {
  return !filter || project.toLowerCase().includes(filter.toLowerCase());
}

/**
 * Where a discovered file is read: into its source's report, only for its gateway claims, or not at all. The
 * first read and every `watch` tick ask the same question, so a filter holds for as long as the command runs.
 */
export function readerFor(st: SourceStatus, f: SourceFile, a: BuildOptions): "report" | "claims" | undefined {
  // A gateway ledger file is not a project's transcript: its rows carry the project "gateway", and Copilot and Codex
  // post-filter only their project lists. Claude and Grok can pre-filter by project (it's in the dir name).
  const transcript = !f.key?.startsWith("gateway:");
  // A transcript a filter leaves out of its report still has to claim what it shares with the ledger, or the rows
  // it vouches for would depend on which project or account was asked about. Codex has done this all along; a Claude
  // transcript does too once the ledger can bill its calls (its `msg_gl_*` rows).
  if ((st.id === "claude" || st.id === "grok") && transcript && !matchesProject(f.project, a.project)) {
    return st.id === "claude" && st.ledger ? "claims" : undefined;
  }
  // Codex account evidence is assigned per API call after parser deduplication:
  // a default root is deliberately "Unknown Codex account" until a gateway
  // vector proves a route. Pre-filtering that root would hide proven calls.
  if (a.account && st.id !== "codex" && !f.account.toLowerCase().includes(a.account.toLowerCase())) {
    return (st.id === "codex" || st.id === "claude" && transcript) && st.ledger ? "claims" : undefined;
  }
  return "report";
}

/**
 * Reads every discovered file once. `watching` is for `watch`'s first read: its later ticks reload the ledger, so a
 * routed call younger than the claim window is left waiting for its row instead of being billed from its rollout.
 * A report has no later tick, so it settles every call at the end of its read.
 */
export function build(a: BuildOptions, periods: Period[], { watching = false }: { watching?: boolean } = {}): Built {
  const sinceMs = Math.min(...periods.map((period) => period.from));
  // Codex project lives inside the file, so don't pre-filter codex by project name.
  const statuses = discover({ sinceMs, agents: a.agents, project: undefined, tolerateDivergentCopies: a.tolerateDivergentCopies });
  const readers = new Map<string, Slot>();
  for (const st of statuses) readers.set(st.id, newSlot(st, periods));
  const claims = new IncrementalReader(new Aggregator());
  const built: Built = { statuses, readers, claims, periods, skipped: [] };
  // Rollouts are read first: a gateway row can only be dropped or backfilled
  // after the transcript it duplicates has already claimed it.
  for (const st of pollOrder(statuses)) {
    const slot = readers.get(st.id)!;
    for (const f of st.files) {
      const target = readerFor(st, f, a);
      const reader = target === "report" ? slot.reader : target === "claims" ? claims : undefined;
      if (!reader) continue;
      try {
        reader.poll(f);
        reader.flush(f, !watching);
      } catch (error) {
        // A malformed file (e.g. a truncated rollout that still passes
        // discovery) must not abort the export. Valid lines already folded
        // stay folded; the file is reported and the rest continues. The
        // archive fuller-read rule refuses a lower observed_calls, so this
        // partial read never lowers stored totals.
        reportSkipped(built, f, error);
      }
    }
  }
  return built;
}

/**
 * Brings a source's status up to date with this tick's discovery: a source that had nothing to read when `watch`
 * started (a ledger with no row for the account yet) can have something now, and its first read must not stay the
 * last word on whether it reports. A source never goes back to having nothing, as a report it has made would not.
 */
function follow(known: SourceStatus, now: SourceStatus): void {
  if (now.parseable) known.parseable = true;
  if (now.ledger) known.ledger = true;
}

/**
 * One watch tick: re-read what each newly discovered file appended since the last tick, into the reader the
 * first read chose for it, with the same filters. Every reader keeps its parsers' state between ticks.
 * Returns the bytes (or ledger events) consumed.
 */
export function pollWatched(built: Built, statuses: SourceStatus[], a: BuildOptions): number {
  let changed = 0;
  // The files each reader is given this tick, and how it carries a kept file this discovery did not find again.
  const found = new Map<IncrementalReader, SourceFile[]>();
  const gone = new Map<IncrementalReader, Absent[]>();
  const readerOf = (st: SourceStatus, slot: Slot, f: SourceFile): IncrementalReader | undefined => {
    const target = readerFor(st, f, a);
    return target === "report" ? slot.reader : target === "claims" ? built.claims : undefined;
  };
  // The first status `carry` seen: they all hand kept state this tick's one reloaded ledger, and the claims reader
  // now holds files of two statuses, so it is carried once, after the loop, not once per status.
  let claimsCarry: ((kept: any) => void) | undefined;
  // This tick's ledger is new, and has to give each rollout's earlier decisions back their rows before any rollout
  // makes a new one: a rollout read first would otherwise take a row another rollout's earlier call held.
  for (const st of pollOrder(statuses)) {
    const slot = built.readers.get(st.id);
    if (!slot) continue;
    follow(slot.status, st);
    for (const f of st.files) {
      const reader = readerOf(st, slot, f);
      if (!reader) continue;
      reader.renew(f);
      const list = found.get(reader);
      if (list) list.push(f);
      else found.set(reader, [f]);
    }
    // A file that left the roots the config names (finished, and filed away) still has decisions the ledger must hold.
    if (st.carry) {
      claimsCarry ??= st.carry;
      gone.set(slot.reader, slot.reader.renewAbsent(found.get(slot.reader) ?? [], st.carry));
    }
  }
  if (claimsCarry) gone.set(built.claims, built.claims.renewAbsent(found.get(built.claims) ?? [], claimsCarry));
  for (const [reader, absent] of gone) changed += reader.settleAbsent(absent);
  for (const st of pollOrder(statuses)) {
    const slot = built.readers.get(st.id);
    if (!slot) continue;
    for (const f of st.files) {
      const reader = readerOf(st, slot, f);
      if (!reader) continue;
      try { changed += reader.poll(f); }
      catch (error) { reportSkipped(built, f, error); }
    }
  }
  return changed;
}

export function applyFilters(r: Report, a: BuildOptions): Report {
  // Post-filter projects for codex/gemini (project known only after parse).
  if (a.project) {
    r.prompts = r.prompts.filter((p) => matchesProject(p.project, a.project));
    r.projects = r.projects.filter((p) => matchesProject(p.project, a.project));
  }
  return r;
}

/** One entry per period, in the order the periods were resolved (oldest first). */
export function reportsByPeriod(built: Built, a: BuildOptions): Map<string, Report[]> {
  const out = new Map<string, Report[]>(built.periods.map((period) => [period.key, []]));
  for (const { sink, status } of built.readers.values()) {
    if (!status.parseable) continue;
    // A source read only so its rollouts could claim ledger rows reports nothing of its own.
    if (status.claimOnly) continue;
    // A report remembers that this Mac's ledger was read, so the archive can tell the month the ledger takes over.
    const tag = (report: Report): Report => applyFilters(status.ledger ? { ...report, ledger: true } : report, a);
    if (sink instanceof MonthlyAggregator) {
      for (const [key, report] of sink.reports(a.top, a.account)) out.get(key)?.push(tag(report));
    } else {
      out.get(built.periods[0]!.key)?.push(tag(sink.report(a.top, a.account)));
    }
  }
  return out;
}

export function reportsFrom(built: Built, a: BuildOptions): Report[] {
  return reportsByPeriod(built, a).get(primaryPeriod(built.periods).key) ?? [];
}
