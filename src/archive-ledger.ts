// The month a gateway ledger takes over. A read with this Mac's ledger moves the routed turns out of the Codex
// report (and out of the Claude Code transcripts in the Claude report) and into the Claude or Copilot ledger rows of
// the same Mac and month. Sources are archived one by one, each
// keeping its fullest read, so a month first archived without the ledger could end up half moved: Codex
// accepting the new read while Claude keeps the old one (its transcripts rotated) loses the routed turns, and
// the opposite counts them twice. So the first time any of those sources takes a read with routed turns, they
// take it together or not at all.
//
// The way back is the same move. Once the gateway is gone, every read counts those turns where the client
// recorded them and routes none, so the per-source rule would refuse it for good and the month would stop
// growing. Its sources take such a read together, when it holds more calls than the archive does.
import type { Database } from "bun:sqlite";
import type { Report } from "./aggregate";
import { storedArchiveSource } from "./spend-report-archive";

/** The sources a routed turn moves between. */
const ROUTED_SOURCES = ["codex", "claude", "copilot"] as const;
type RoutedSource = (typeof ROUTED_SOURCES)[number];

export type Verdict = "accept" | "reject";

/**
 * Whether a stored read of a month and archive label sits under a historical-coverage guard (report-coverage.ts).
 * A takeover that involves a guarded member is rejected as a whole: the guarded month is preserved whatever the
 * other sources do, so letting just one of them move would split the routed turns across placements. The
 * callback verifies the guard's scope and baseline hash against what is stored and fails closed on a mismatch.
 */
export interface GuardedReads {
  isGuarded(month: string, archiveLabel: string): boolean;
}

export interface StoredRead {
  observed: number;
  routed: number;
  ledger: boolean;
  /** When the stored read was written, in epoch milliseconds. */
  at: number;
}

/** The counting columns of one stored row, as the archive keeps them (NULL on rows from before each column). */
export interface ArchivedCounts {
  calls: number;
  observed: number | null;
  routed: number | null;
  ledger: number | null;
  updatedAt: number;
}

/** The read a stored row describes, with the defaults the archive's own queries apply (`storedRead`). */
export function storedReadOf(row: ArchivedCounts): StoredRead {
  return { observed: row.observed ?? row.calls, routed: row.routed ?? 0, ledger: row.ledger === 1, at: row.updatedAt };
}

/** What the archive holds under one label, read by `planLedgerMonths` before anything is written. */
export interface StoredReads {
  /** The label an installation's reports of `source` are stored under, or undefined when none is bound yet. */
  label(source: string, installationId?: string): string | undefined;
  /** The stored reads of one month under one label: its report row and its month row, when they exist. */
  reads(month: string, label: string): StoredRead[];
}

/** Reads the archive with one statement per lookup. The writer supplies a snapshot that needs no statements. */
export function databaseReads(db: Database): StoredReads {
  return {
    label: (source, installationId) => storedArchiveSource(db, source, installationId),
    reads: (month, label) => [storedRead(db, "spend_report", month, label), storedRead(db, "spend_month", month, label)]
      .filter((row): row is StoredRead => !!row),
  };
}

interface Member {
  source: RoutedSource;
  /** The fullest read of this source offered in this run. */
  incoming?: Report;
  /** Other offers of the same month and installation in this run, which the fullest one speaks for. */
  rest: Report[];
  /** What the archive holds for it, in either table. */
  stored: StoredRead[];
  /** The label its rows are stored under, when the archive has bound this installation to one. */
  archived?: string;
}

const observedOf = (report: Report): number => report.observedCalls ?? report.apiCalls;
const routedOf = (report?: Report): number => report?.routedCalls ?? 0;

function split(source: string): { machine: string; agent: string } {
  const at = source.lastIndexOf(":");
  return at > 0 ? { machine: source.slice(0, at), agent: source.slice(at + 1) } : { machine: "", agent: source };
}

function storedRead(db: Database, table: "spend_report" | "spend_month", month: string, source: string): StoredRead | undefined {
  const row = db.query<{ observed: number; routed: number; ledger: number; at: number }, [string, string]>(`
    SELECT COALESCE(observed_calls, calls) AS observed, COALESCE(routed_calls, 0) AS routed, COALESCE(ledger, 0) AS ledger, updated_at AS at
    FROM ${table} WHERE month = ? AND source = ?
  `).get(month, source);
  return row ? { observed: row.observed, routed: row.routed, ledger: row.ledger === 1, at: row.at } : undefined;
}

/** The per-source rule (see `fullerRead`), checked here before anything is written. */
const fuller = (report: Report, stored: StoredRead): boolean =>
  observedOf(report) >= stored.observed && routedOf(report) >= stored.routed;

/**
 * Whether a run without any gateway ledger may replace reads that billed routed turns through one. Codex gets its
 * routed turns back, so it must observe all it observed before. The others may lose only the ledger rows that went
 * back to Codex. Together they must hold more calls than are stored, each routed turn counted once. A read taken
 * after the month ended saw all of it, so that month is complete and never changes this way.
 */
function handsBack(involved: Member[]): boolean {
  const rows = involved.flatMap((m) => m.stored).filter((row) => row.routed > 0);
  if (!rows.length) return false;
  let offered = 0, held = 0, left = 0, billed = 0, short = 0;
  for (const { source, incoming, stored } of involved) {
    if (!incoming) {
      if (stored.length) return false;
      continue;
    }
    if (incoming.ledger || routedOf(incoming) > 0) return false;
    if (rows.some((row) => row.at >= incoming.period!.to)) return false;
    const seen = observedOf(incoming);
    if (stored.some((row) => seen < (source === "codex" ? row.observed : row.observed - row.routed))) return false;
    offered += seen;
    const observed = Math.max(0, ...stored.map((row) => row.observed)), routed = Math.max(0, ...stored.map((row) => row.routed));
    held += observed;
    if (source === "codex") left += routed;
    else {
      billed += routed;
      short += Math.max(0, observed - seen);
    }
  }
  if (short > left) return false;
  // A turn that left Codex is observed there and again in the source that billed it, as far as that one is stored.
  return offered > held - Math.min(left, billed);
}

/**
 * Decides, before anything is written, the reports that must be archived together with their month's other
 * routed sources: "accept" writes each of them whatever is stored, "reject" writes none of them. A report this
 * returns nothing for is archived on its own, as before.
 */
export function planLedgerMonths(
  db: Database, reports: Report[], guardedReads?: GuardedReads, reads: StoredReads = databaseReads(db),
): Map<Report, Verdict> {
  const groups = new Map<string, { month: string; machine: string; installationId?: string; incoming: Map<RoutedSource, Report[]> }>();
  for (const report of reports) {
    if (!report.period?.month || observedOf(report) <= 0) continue;
    const { machine, agent } = split(report.source);
    if (!(ROUTED_SOURCES as readonly string[]).includes(agent)) continue;
    const key = JSON.stringify([report.period.key, machine, report.installationId ?? ""]);
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { month: report.period.key, machine, installationId: report.installationId, incoming: new Map() }));
    const list = group.incoming.get(agent as RoutedSource) ?? [];
    list.push(report);
    group.incoming.set(agent as RoutedSource, list);
  }

  const verdicts = new Map<Report, Verdict>();
  for (const group of groups.values()) {
    const members = ROUTED_SOURCES.map((source): Member => {
      const label = group.machine ? `${group.machine}:${source}` : source;
      const archived = reads.label(label, group.installationId);
      const stored = archived ? reads.reads(group.month, archived) : [];
      // One installation's month offered twice in one run: the fullest offer speaks for it.
      const offers = [...(group.incoming.get(source) ?? [])].sort((a, b) => observedOf(b) - observedOf(a));
      return { source, incoming: offers[0], rest: offers.slice(1), stored, archived };
    });
    // Codex is where routed turns leave from. Claude and Copilot matter when routed turns reach them (or, for Claude,
    // leave its transcripts), or when this run did not read them, so nothing says whether they do; a read of one that
    // routed nothing is its own affair.
    const involved = members.filter((m) => m.source === "codex" || routedOf(m.incoming) > 0
      || m.stored.some((row) => row.routed > 0) || (!m.incoming && m.stored.length > 0));
    const takesOver = involved.some((m) => routedOf(m.incoming) > 0) && involved.some((m) => m.stored.some((row) => !row.ledger));
    const returns = !takesOver && handsBack(involved);
    if (!takesOver && !returns) continue;
    // Without a ledger to place, a guarded month leaves its other sources to the per-source rule, as before.
    if (returns && guardedReads && involved.some((m) => guardedReads.isGuarded(group.month, m.archived ?? m.source))) continue;
    // A guarded member cannot take part in a forced move, so none of them does; each source keeps its stored
    // month and falls back to the ordinary per-source rule rather than half of the month moving.
    if (guardedReads && involved.some((m) => guardedReads.isGuarded(group.month, m.archived ?? m.source))) {
      for (const member of involved) {
        if (member.incoming) verdicts.set(member.incoming, "reject");
        for (const extra of member.rest) verdicts.set(extra, "reject");
      }
      continue;
    }
    // Every source that holds a read of this month has to offer a fuller one, or none of them changes.
    const together = returns || involved.every((m) => m.incoming ? m.stored.every((row) => fuller(m.incoming!, row)) : !m.stored.length);
    for (const m of involved) {
      if (m.incoming) verdicts.set(m.incoming, together ? "accept" : "reject");
      for (const extra of m.rest) verdicts.set(extra, "reject");
    }
  }
  return verdicts;
}
