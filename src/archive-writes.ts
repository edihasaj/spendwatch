// The transaction body of writeMonthlySpend. It archives every month the run read, as it always has, but it reads what
// the archive holds in a few bulk queries first and writes only what would change. A (month, archive source) whose
// stored rows already hold this run's values is left alone, so its row versions and the website's read cache stay valid.
import type { Database } from "bun:sqlite";
import type { Report } from "./aggregate";
import { batches } from "./archive-batch";
import { planLedgerMonths, type GuardedReads } from "./archive-ledger";
import { ArchiveSnapshot, stateKey, type SnapshotEntry } from "./archive-state";
import { archiveReport, archiveSource, archivedReportJson, fullerRead } from "./spend-report-archive";
import { guardForReport, verifiedGuardBaseline, type CaptureGuard } from "./report-coverage";
import { dailyBuckets, planDayWrites, validDailyBuckets, writeDays, type DailyBuckets } from "./token-days";

/** Projects kept per month and source. Enough to show where the month went. */
export const PROJECTS_PER_SOURCE = 20;

/** The stored capture time of a day set only ever rises: a later measurement replaces an earlier one. */
const CAPTURE_SQL = `INSERT INTO spend_token_capture VALUES (?,?,?,?)
  ON CONFLICT(source,time_zone,month) DO UPDATE SET measured_at=MAX(spend_token_capture.measured_at,excluded.measured_at)`;

const upsertMonthSql = (force: boolean) => `
  INSERT INTO spend_month(month, source, tokens, cost, calls, observed_calls, ledger, routed_calls, sessions, first_ts, updated_at)
  VALUES (?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(month, source) DO UPDATE SET
    tokens = excluded.tokens, cost = excluded.cost, calls = excluded.calls,
    observed_calls = excluded.observed_calls, ledger = excluded.ledger, routed_calls = excluded.routed_calls,
    sessions = excluded.sessions, first_ts = excluded.first_ts, updated_at = excluded.updated_at
  WHERE ${force ? "1 = 1" : fullerRead("spend_month")}`;

/** The widest spread of month ends across time zones (UTC-12 to UTC+14) is 26 hours. */
const ZONE_SPREAD_MS = 26 * 3_600_000;

/** A run's entry, with the names the database stores and whether its month's verdict forces the write. */
interface Entry {
  /** The report as the Mac sent it: the archive stores its JSON, so the JSON comes from here. */
  report: Report;
  /** The same report with the names the database stores, which every key and every bound name is built from. */
  plan: Report;
  source: string;
  force: boolean;
  daily: DailyBuckets | undefined;
  /** The time zone is unknown: its day rows throw when they are written, as before, and not before. */
  zone: boolean;
}

/** The report with the names the database stores: a lone surrogate becomes U+FFFD in both engines. */
function storedNames(report: Report): Report {
  return {
    ...report,
    source: report.source.toWellFormed(),
    ...(report.installationId === undefined ? {} : { installationId: report.installationId.toWellFormed() }),
    projects: report.projects.map((project) => ({ ...project, project: project.project.toWellFormed() })),
  };
}

/** The project rows a run writes for a report: the largest PROJECTS_PER_SOURCE with any tokens. */
function projectRows(report: Report): Array<{ project: string; tokens: number; cost: number }> {
  return report.projects.slice(0, PROJECTS_PER_SOURCE)
    .filter((project) => project.tokens > 0)
    .map((project) => ({ project: project.project, tokens: Math.round(project.tokens), cost: project.cost }));
}

/**
 * Whether a stored update time may stay as it is. handsBack reads it: a read of a month whose end the time has reached
 * saw all of that month. Each zone ends its month at its own instant, so a time at least ZONE_SPREAD_MS past this
 * report's end is past every zone's end, and it stays. Before that, the time is rewritten, as the old writer always
 * did, once this run is later than it and the month has closed in some zone. A clock that went backwards keeps the
 * later time, where the old writer stored the earlier one and could make a closed month look open again. That is the
 * only case in which the stored time can differ from the old writer's. While the month is open in every zone, neither
 * time tells a reader that the month is complete, so nothing is written.
 */
function settledMarker(stored: number, end: number, now: number): boolean {
  if (stored >= end + ZONE_SPREAD_MS) return true;
  if (now <= stored) return true;
  return now < end - ZONE_SPREAD_MS;
}

/**
 * Whether writing this entry would leave every stored value as it is. Each comparison below is needed: a row a
 * previous version, a merge or a restore left different must be written, so each is checked and not assumed.
 * - The report JSON text and the calls, observed, ledger and routed columns: they are what a fuller-read check and the
 *   ledger planner compare. NULL columns (rows from before each column) differ from any value, so they are rewritten.
 * - The month row, its projects, and the day and capture rows, each compared with the value the run would store.
 * - The update times, which handsBack reads (see settledMarker).
 * A dirty pair is never unchanged: an earlier write in this run may have changed what this decision would compare.
 */
function unchanged(snapshot: ArchiveSnapshot, entry: Entry, generatedAt: number): boolean {
  // An unknown time zone is never compared: the write path decides, and throws only if it is going to write the days.
  if (entry.zone) return false;
  const { report, plan, source, daily } = entry;
  const period = plan.period!;
  const key = stateKey(period.key, source);
  if (snapshot.dirty.has(key)) return false;
  const counts = snapshot.counts(period.key, source), row = snapshot.months.get(key), json = snapshot.reportJson.get(key);
  // Without the stored JSON the report was not read: its capture time is older than this measurement, so it is written.
  if (!counts || !row || json === undefined) return false;
  const observed = report.observedCalls ?? report.apiCalls, routed = report.routedCalls ?? 0, ledger = report.ledger ? 1 : 0;
  if (json !== archivedReportJson(report) || counts.calls !== report.apiCalls || counts.observed !== observed ||
      counts.routed !== routed || counts.ledger !== ledger) return false;
  if (row.tokens !== Math.round(report.totalTokens) || row.cost !== report.totalCost || row.calls !== report.apiCalls ||
      row.observed !== observed || row.routed !== routed || row.ledger !== ledger || row.sessions !== report.sessions ||
      row.firstTs !== (report.sinceTs || null)) return false;
  if (!settledMarker(counts.updatedAt, period.to, generatedAt) || !settledMarker(row.updatedAt, period.to, generatedAt)) return false;
  const want = new Map<string, { tokens: number; cost: number }>();
  for (const project of projectRows(plan)) {
    // A repeated project name would fail the insert; leaving it to the write keeps that failure exactly as it was.
    if (want.has(project.project)) return false;
    want.set(project.project, { tokens: project.tokens, cost: project.cost });
  }
  const held = snapshot.projectsOf(key);
  if (held.size !== want.size) return false;
  for (const [name, value] of want) {
    const stored = held.get(name);
    if (!stored || stored.tokens !== value.tokens || stored.cost !== value.cost) return false;
  }
  if (!daily) return true;
  // A stored read whose totals match is accepted as a replacement, so its days are replaced, not merged.
  const plannedDays = planDayWrites(snapshot.dayStore(source, daily.timeZone), daily, period, "replace");
  if (plannedDays.remove.length || plannedDays.write.length) return false;
  return snapshot.captureCovers(source, daily, plan);
}

/** Writes the day rows and the capture time of one entry, as `archiveTokenDays` always did. */
function writeDayRows(db: Database, snapshot: ArchiveSnapshot, entry: Entry, mode: "replace" | "merge"): void {
  const daily = entry.zone ? validDailyBuckets(entry.report) : entry.daily;
  if (!daily) return;
  const { plan, source } = entry;
  const month = plan.period!.key;
  const store = snapshot.dayStore(source, daily.timeZone);
  writeDays(db, source, daily.timeZone, store, planDayWrites(store, daily, plan.period, mode));
  const captureKey = stateKey(source, daily.timeZone, month);
  const held = snapshot.captures.get(captureKey);
  // MAX(stored, measured): a stored time at or after this measurement is already what the row would hold.
  if (held !== undefined && held >= daily.measuredAt) return;
  db.prepare(CAPTURE_SQL).run(source, daily.timeZone, month, daily.measuredAt);
  snapshot.captures.set(captureKey, daily.measuredAt);
}

/**
 * Archives the reports of one run. The verdicts, guards and source labels are decided before any row is written, in
 * the same order as before. Returns the months whose month row changed, and how many month and project rows were written.
 */
export function archiveMonths(
  db: Database, reports: Report[], opts: { generatedAt: number; guards?: CaptureGuard[] },
): { months: string[]; rows: number } {
  const guards = opts.guards;
  // A guard protects the exact stored month under an archive label; its scope and baseline hash are checked against
  // those stored bytes, and a mismatch fails the run closed rather than writing over the month.
  const guardedLabels = new Set((guards ?? []).map((guard) =>
    stateKey(guard.month, verifiedGuardBaseline(db, guard).archiveLabel)));
  const isGuarded = (month: string, archiveLabel: string): boolean => guardedLabels.has(stateKey(month, archiveLabel));
  const plans = reports.map(storedNames);
  const snapshot = ArchiveSnapshot.before(db, plans.flatMap((plan) => plan.period?.key ? [plan.period.key] : []));
  // Decided before anything is written: the sources of a month the ledger takes over move together, and a takeover that
  // would force a guarded member's month moves no one.
  const verdicts = planLedgerMonths(db, plans, guards ? { isGuarded } satisfies GuardedReads : undefined, snapshot);
  const entries: Entry[] = [];
  for (let index = 0; index < reports.length; index++) {
    const report = reports[index]!, plan = plans[index]!;
    // A month whose every call was routed to the gateway bills nothing here but still observed calls: it has to replace
    // a stale row that counted those turns, so observed calls decide, not billed ones.
    if (!plan.period?.month || (plan.observedCalls ?? plan.apiCalls) <= 0) continue;
    const verdict = verdicts.get(plan);
    // Left out with its month's other sources: nothing of it is written, its days included.
    if (verdict === "reject") continue;
    // A guarded scope keeps its stored month, its projects, and its day rows whatever this read observed.
    if (guards && guardForReport(guards, plan)) {
      if (isGuarded(plan.period.key, snapshot.label(plan.source, plan.installationId) ?? plan.source)) continue;
    }
    // Labels are bound in report order, exactly as the write loop used to bind them one report at a time.
    const source = archiveSource(db, plan, snapshot.rowsOf(plan.source));
    const daily = dailyBuckets(report);
    entries.push({
      report, plan, source, force: verdict === "accept",
      daily: daily === "zone" ? undefined : daily, zone: daily === "zone",
    });
  }
  snapshot.loadWritten(db, entries.filter((entry) => !entry.zone)
    .map((entry): SnapshotEntry => ({ report: entry.plan, source: entry.source, daily: entry.daily })));

  const upsertMonth = db.prepare(upsertMonthSql(false)), upsertForcedMonth = db.prepare(upsertMonthSql(true));
  const clearProjects = db.prepare("DELETE FROM spend_month_project WHERE month = ? AND source = ?");
  const months = new Set<string>();
  let rows = 0;
  for (const entry of entries) {
    if (unchanged(snapshot, entry, opts.generatedAt)) continue;
    const { report, plan, source, force } = entry;
    const month = plan.period!.key;
    snapshot.dirty.add(stateKey(month, source));
    // The full report decides first: its acceptance says whether this run really saw the whole month, which picks the
    // daily detail's mode.
    const outcome = archiveReport(db, report, source, opts.generatedAt, force);
    // Days from reads that bill routed turns in different sources must not be maxed into each other, or those turns
    // would count twice; such a read leaves the days alone.
    if (outcome !== "placement") writeDayRows(db, snapshot, entry, outcome === "accepted" ? "replace" : "merge");
    const result = (force ? upsertForcedMonth : upsertMonth).run(
      month, source, Math.round(report.totalTokens), report.totalCost, report.apiCalls,
      report.observedCalls ?? report.apiCalls, report.ledger ? 1 : 0, report.routedCalls ?? 0, report.sessions,
      report.sinceTs || null, opts.generatedAt,
    );
    // A rejected month row means the archive already holds a fuller read of it, so its projects are the fuller ones too.
    if (!result.changes) continue;
    months.add(month);
    rows++;
    // A source rewrites its own project rows wholesale, so a project that went quiet disappears from the month.
    clearProjects.run(month, source);
    const projects = projectRows(plan);
    for (const group of batches(projects)) {
      db.prepare("INSERT INTO spend_month_project(month, source, project, tokens, cost, updated_at) VALUES " +
        group.map(() => "(?,?,?,?,?,?)").join(","))
        .run(...group.flatMap((project) => [month, source, project.project, project.tokens, project.cost, opts.generatedAt]));
    }
    rows += projects.length;
  }
  return { months: [...months].sort(), rows };
}
