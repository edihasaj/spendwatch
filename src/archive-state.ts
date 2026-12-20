// What the archive holds, read in bulk. A run loads each kind of row with one statement per 200 keys, so an import
// costs the same number of statements whether it carries one report or fifty. Writes keep the snapshot in step, so
// a later decision in the same run sees what an earlier one wrote.
import type { Database } from "bun:sqlite";
import type { Report } from "./aggregate";
import { batches, placeholders } from "./archive-batch";
import { storedReadOf, type ArchivedCounts, type StoredRead, type StoredReads } from "./archive-ledger";
import { storedSourceIn, type InstallationRow } from "./spend-report-archive";
import { dayKey, type DailyBuckets, type DayStore, type StoredDay } from "./token-days";

/** One stored month row: the totals a reader shows, and the counting columns it is compared by. */
export interface MonthRow extends ArchivedCounts {
  tokens: number;
  cost: number;
  sessions: number;
  firstTs: number | null;
}

/** A run's entry: one report, the archive label it is stored under, and its validated day buckets (if any). */
export interface SnapshotEntry {
  report: Report;
  source: string;
  daily: DailyBuckets | undefined;
}

/** A key for a row that several columns identify, built the same way everywhere. */
export const stateKey = (...parts: string[]): string => JSON.stringify(parts);

/** Distinct keys, each a list of column values, in first-seen order. */
function uniqueKeys(keys: string[][]): string[][] {
  const seen = new Map<string, string[]>();
  for (const key of keys) seen.set(JSON.stringify(key), key);
  return [...seen.values()];
}

/** `(a = ? AND b = ?) OR …`, one group per key: exact lookups that an IN list cannot express for several columns. */
const exactKeys = (count: number, columns: string[]): string =>
  Array.from({ length: count }, () => "(" + columns.map((column) => `${column} = ?`).join(" AND ") + ")").join(" OR ");

export class ArchiveSnapshot implements StoredReads {
  private readonly installations = new Map<string, InstallationRow[]>();
  private readonly reportCounts = new Map<string, ArchivedCounts>();
  /** Stored month rows by `stateKey(month, label)`. */
  readonly months = new Map<string, MonthRow>();
  /** Stored report JSON by `stateKey(month, label)`; loaded only for the labels this run writes. */
  readonly reportJson = new Map<string, string>();
  /** Stored project rows by `stateKey(month, label)`, then by project name. */
  readonly projects = new Map<string, Map<string, { tokens: number; cost: number }>>();
  /** Stored capture times by `stateKey(label, timeZone, month)`. */
  readonly captures = new Map<string, number>();
  private readonly days = new Map<string, DayStore>();
  /** The (month, label) pairs this run has already written. A pair is never proven unchanged after a write. */
  readonly dirty = new Set<string>();

  /**
   * Reads the installations and the report and month rows of `months` before the run writes anything. Everything the
   * ledger planner and the first decision need comes from these three statements.
   */
  static before(db: Database, months: string[]): ArchiveSnapshot {
    const snapshot = new ArchiveSnapshot();
    const installs = db.query<{ source: string } & InstallationRow, []>(
      "SELECT source, installation_id, archive_source FROM spend_installation " +
      "ORDER BY source, CASE WHEN archive_source = source THEN 0 ELSE 1 END, archive_source",
    ).all();
    for (const row of installs) {
      const rows = snapshot.installations.get(row.source) ?? [];
      rows.push({ installation_id: row.installation_id, archive_source: row.archive_source });
      snapshot.installations.set(row.source, rows);
    }
    for (const group of batches([...new Set(months)])) {
      const inMonths = placeholders(group.length);
      for (const row of db.query<{
        month: string; source: string; calls: number; observed_calls: number | null;
        ledger: number | null; routed_calls: number | null; updated_at: number;
      }, string[]>(`SELECT month, source, calls, observed_calls, ledger, routed_calls, updated_at
          FROM spend_report WHERE month IN (${inMonths})`).all(...group)) {
        snapshot.reportCounts.set(stateKey(row.month, row.source), {
          calls: row.calls, observed: row.observed_calls, ledger: row.ledger,
          routed: row.routed_calls, updatedAt: row.updated_at,
        });
      }
      for (const row of db.query<{
        month: string; source: string; tokens: number; cost: number; calls: number; observed_calls: number | null;
        ledger: number | null; routed_calls: number | null; sessions: number; first_ts: number | null; updated_at: number;
      }, string[]>(`SELECT month, source, tokens, cost, calls, observed_calls, ledger, routed_calls, sessions, first_ts, updated_at
          FROM spend_month WHERE month IN (${inMonths})`).all(...group)) {
        snapshot.months.set(stateKey(row.month, row.source), {
          tokens: row.tokens, cost: row.cost, calls: row.calls, observed: row.observed_calls, ledger: row.ledger,
          routed: row.routed_calls, sessions: row.sessions, firstTs: row.first_ts, updatedAt: row.updated_at,
        });
      }
    }
    return snapshot;
  }

  /**
   * Loads what the run's entries are compared with. Capture times come first: an entry whose stored capture is older
   * than its measurement must be written, so its report JSON and projects are never read. Those two are loaded only for
   * the exact (month, source) pairs that can still match. Day rows are loaded for every entry with day detail, because a
   * changed entry writes its days against them.
   */
  loadWritten(db: Database, entries: SnapshotEntry[]): void {
    const triples = uniqueKeys(entries.flatMap((entry) => entry.daily
      ? [[entry.source, entry.daily.timeZone, entry.report.period!.key]] : []));
    for (const group of batches(triples)) {
      for (const row of db.query<{ source: string; time_zone: string; month: string; measured_at: number }, string[]>(
        `SELECT source, time_zone, month, measured_at FROM spend_token_capture WHERE ${exactKeys(group.length, ["source", "time_zone", "month"])}`)
        .all(...group.flat())) {
        this.captures.set(stateKey(row.source, row.time_zone, row.month), row.measured_at);
      }
    }
    const candidates = entries.filter((entry) => !entry.daily || this.captureCovers(entry.source, entry.daily, entry.report));
    const pairs = uniqueKeys(candidates.map((entry) => [entry.report.period!.key, entry.source]));
    for (const group of batches(pairs)) {
      for (const row of db.query<{ month: string; source: string; report_json: string }, string[]>(
        `SELECT month, source, report_json FROM spend_report WHERE ${exactKeys(group.length, ["month", "source"])}`)
        .all(...group.flat())) {
        this.reportJson.set(stateKey(row.month, row.source), row.report_json);
      }
      for (const row of db.query<{ month: string; source: string; project: string; tokens: number; cost: number }, string[]>(
        `SELECT month, source, project, tokens, cost FROM spend_month_project WHERE ${exactKeys(group.length, ["month", "source"])}`)
        .all(...group.flat())) {
        const key = stateKey(row.month, row.source);
        const projects = this.projects.get(key) ?? new Map<string, { tokens: number; cost: number }>();
        projects.set(row.project, { tokens: row.tokens, cost: row.cost });
        this.projects.set(key, projects);
      }
    }
    this.loadDays(db, entries.flatMap((entry) => entry.daily ? [{ source: entry.source, report: entry.report, daily: entry.daily }] : []));
  }

  /** Whether a stored capture time is already at or after this measurement, so the entry can be unchanged. */
  captureCovers(source: string, daily: DailyBuckets, report: Report): boolean {
    const captured = this.captures.get(stateKey(source, daily.timeZone, report.period!.key));
    return captured !== undefined && captured >= daily.measuredAt;
  }

  private loadDays(db: Database, entries: Array<{ source: string; report: Report; daily: DailyBuckets }>): void {
    if (!entries.length) return;
    const labels = [...new Set(entries.map((entry) => entry.source))];
    const zones = [...new Set(entries.map((entry) => entry.daily.timeZone))];
    let first = "", last = "";
    for (const entry of entries) {
      this.dayStore(entry.source, entry.daily.timeZone);
      const format = new Intl.DateTimeFormat("en-CA", { timeZone: entry.daily.timeZone });
      const period = entry.report.period!;
      for (const day of [...entry.daily.rows.map((row) => row.day), format.format(period.from), format.format(period.to - 1)]) {
        if (!first || day < first) first = day;
        if (!last || day > last) last = day;
      }
    }
    for (const labelGroup of batches(labels)) {
      for (const row of db.query<{ day: string; source: string; time_zone: string; model: string; tokens: number; measured_at: number }, Array<string | number>>(
        `SELECT day, source, time_zone, model, tokens, measured_at FROM spend_token_day
         WHERE source IN (${placeholders(labelGroup.length)}) AND day >= ? AND day <= ?
         AND time_zone IN (${placeholders(zones.length)})`).all(...labelGroup, first, last, ...zones)) {
        this.dayStore(row.source, row.time_zone).set(dayKey(row.day, row.model),
          { day: row.day, model: row.model, tokens: row.tokens, measuredAt: row.measured_at });
      }
    }
  }

  /** The installations of one source, live: a write re-reads them into this same list. */
  rowsOf(source: string): InstallationRow[] {
    let rows = this.installations.get(source);
    if (!rows) this.installations.set(source, (rows = []));
    return rows;
  }

  label(source: string, installationId?: string): string | undefined {
    return storedSourceIn(this.rowsOf(source), source, installationId);
  }

  reads(month: string, label: string): StoredRead[] {
    const found: StoredRead[] = [];
    const counts = this.reportCounts.get(stateKey(month, label));
    if (counts) found.push(storedReadOf(counts));
    const row = this.months.get(stateKey(month, label));
    if (row) found.push(storedReadOf(row));
    return found;
  }

  counts(month: string, label: string): ArchivedCounts | undefined {
    return this.reportCounts.get(stateKey(month, label));
  }

  projectsOf(key: string): Map<string, { tokens: number; cost: number }> {
    return this.projects.get(key) ?? new Map();
  }

  /** The stored day rows of one label and time zone, live: `writeDays` keeps them in step with the database. */
  dayStore(source: string, timeZone: string): DayStore {
    const key = stateKey(source, timeZone);
    let store = this.days.get(key);
    if (!store) this.days.set(key, (store = new Map<string, StoredDay>()));
    return store;
  }
}
