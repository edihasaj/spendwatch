// The row-by-row archive writer this change replaces: master's writeMonthlySpend and archiveTokenDays, kept verbatim as
// the reference the differential test compares against. Only the imports differ: it opens SQLite directly, and the
// archive helpers it calls are the ones that did not change. Do not edit it to match the new writer.
import { Database } from "bun:sqlite";
import type { Report } from "../src/aggregate";
import { planLedgerMonths, type GuardedReads } from "../src/archive-ledger";
import { guardForReport, verifiedGuardBaseline, type CaptureGuard } from "../src/report-coverage";
import { addArchiveColumns, archiveReport, archiveSource, fullerRead, initReportArchive, storedArchiveSource } from "../src/spend-report-archive";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS spend_month (
  month TEXT NOT NULL,
  source TEXT NOT NULL,
  tokens INTEGER NOT NULL,
  cost REAL NOT NULL,
  calls INTEGER NOT NULL,
  observed_calls INTEGER,
  ledger INTEGER,
  routed_calls INTEGER,
  sessions INTEGER NOT NULL,
  first_ts INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (month, source)
);
CREATE INDEX IF NOT EXISTS idx_spend_month ON spend_month(month);
CREATE TABLE IF NOT EXISTS spend_month_project (
  month TEXT NOT NULL,
  source TEXT NOT NULL,
  project TEXT NOT NULL,
  tokens INTEGER NOT NULL,
  cost REAL NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (month, source, project)
);
CREATE INDEX IF NOT EXISTS idx_spend_month_project ON spend_month_project(month);
`;

const PROJECTS_PER_SOURCE = 20;

export function archiveTokenDays(db: Database, report: Report, source: string, mode: "replace" | "merge" = "merge"): void {
  const daily = report.tokenDays;
  if (!daily || !Number.isSafeInteger(daily.measuredAt) || daily.measuredAt <= 0) return;
  new Intl.DateTimeFormat("en-CA", {timeZone: daily.timeZone}).format(daily.measuredAt);
  const keys = new Set<string>();
  let total = 0;
  for (const row of daily.rows) {
    const key = JSON.stringify([row.day, row.model]);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.day) || typeof row.model !== "string" ||
        !Number.isSafeInteger(row.tokens) || row.tokens < 0 || keys.has(key)) return;
    keys.add(key); total += row.tokens;
  }
  if (total !== report.totalTokens) return; // missing timestamps are not measured zero
  if (mode === "replace" && report.period) {
    // Day keys are ISO in this timezone, so a text range covers the period.
    const day = (ts: number) => new Intl.DateTimeFormat("en-CA", {timeZone: daily.timeZone}).format(ts);
    db.prepare("DELETE FROM spend_token_day WHERE source = ? AND time_zone = ? AND day >= ? AND day <= ?")
      .run(source, daily.timeZone, day(report.period.from), day(report.period.to - 1));
  }
  db.prepare(`
    INSERT INTO spend_token_capture VALUES (?,?,?,?)
    ON CONFLICT(source,time_zone,month) DO UPDATE SET
      measured_at=MAX(spend_token_capture.measured_at,excluded.measured_at)
  `).run(source, daily.timeZone, report.period!.key, daily.measuredAt);
  const upsert = db.prepare(`
    INSERT INTO spend_token_day VALUES (?,?,?,?,?,?)
    ON CONFLICT(day,source,time_zone,model) DO UPDATE SET
      measured_at=CASE WHEN excluded.tokens>=spend_token_day.tokens THEN excluded.measured_at ELSE spend_token_day.measured_at END,
      tokens=MAX(spend_token_day.tokens,excluded.tokens)
  `);
  // Named as SQLite on macOS stores it: the SQLite inside Bun on Linux writes three replacement characters for a lone surrogate.
  for (const row of daily.rows) upsert.run(row.day, source, daily.timeZone, row.model.toWellFormed(), row.tokens, daily.measuredAt);
}

export function referenceWriteMonthlySpend(
  path: string,
  reports: Report[],
  opts: { generatedAt: number; guards?: CaptureGuard[] },
): { months: string[]; rows: number } {
  const db = new Database(path);
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(SCHEMA);
    initReportArchive(db);
    addArchiveColumns(db, "spend_month");
    const upsert = (force: boolean) => db.prepare(`
      INSERT INTO spend_month(month, source, tokens, cost, calls, observed_calls, ledger, routed_calls, sessions, first_ts, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(month, source) DO UPDATE SET
        tokens = excluded.tokens, cost = excluded.cost, calls = excluded.calls,
        observed_calls = excluded.observed_calls, ledger = excluded.ledger, routed_calls = excluded.routed_calls,
        sessions = excluded.sessions, first_ts = excluded.first_ts, updated_at = excluded.updated_at
      WHERE ${force ? "1 = 1" : fullerRead("spend_month")}
    `);
    // A source rewrites its own project rows wholesale, so a project that went
    // quiet disappears from the month instead of lingering at a stale total.
    const clearProjects = db.prepare("DELETE FROM spend_month_project WHERE month = ? AND source = ?");
    const insertProject = db.prepare(`
      INSERT INTO spend_month_project(month, source, project, tokens, cost, updated_at)
      VALUES (?,?,?,?,?,?)
    `);
    const months = new Set<string>();
    let rows = 0;
    const tx = db.transaction(() => {
      // A guard protects the exact stored month under an archive label; its scope and baseline hash are checked
      // against those stored bytes, and a mismatch fails the run closed rather than writing over the month.
      const guards = opts.guards;
      const guardedLabels = new Set((guards ?? []).map((guard) =>
        JSON.stringify([guard.month, verifiedGuardBaseline(db, guard).archiveLabel])));
      const isGuarded = (month: string, archiveLabel: string): boolean =>
        guardedLabels.has(JSON.stringify([month, archiveLabel]));
      // Decided before anything is written: the sources of a month the ledger takes over move together, and a
      // takeover that would force a guarded member's month moves no one.
      const together = planLedgerMonths(db, reports, guards ? { isGuarded } satisfies GuardedReads : undefined);
      for (const report of reports) {
        // A month whose every call was routed to the gateway bills nothing here but still observed calls:
        // it has to replace a stale row that counted those turns, so observed calls decide, not billed ones.
        if (!report.period?.month || (report.observedCalls ?? report.apiCalls) <= 0) continue;
        const verdict = together.get(report);
        // Left out with its month's other sources: nothing of it is written, its days included.
        if (verdict === "reject") continue;
        // A guarded scope keeps its stored month, its projects, and its day rows whatever this read observed —
        // even a larger, newer count and even a forced takeover: writing nothing of it is the point of the guard.
        if (guards && guardForReport(guards, report)) {
          if (isGuarded(report.period.key, storedArchiveSource(db, report.source, report.installationId) ?? report.source)) continue;
        }
        const force = verdict === "accept";
        const source = archiveSource(db, report);
        // The full report decides first: its acceptance says whether this run
        // really saw the whole month, which picks the daily detail's mode.
        const outcome = archiveReport(db, report, source, opts.generatedAt, force);
        // Days from reads that bill routed turns in different sources must not be maxed into each other, or
        // those turns would count twice; such a read leaves the days alone.
        if (outcome !== "placement") archiveTokenDays(db, report, source, outcome === "accepted" ? "replace" : "merge");
        const result = upsert(force).run(
          report.period.key,
          source,
          Math.round(report.totalTokens),
          report.totalCost,
          report.apiCalls,
          report.observedCalls ?? report.apiCalls,
          report.ledger ? 1 : 0,
          report.routedCalls ?? 0,
          report.sessions,
          report.sinceTs || null,
          opts.generatedAt,
        );
        // A rejected month row means the archive already holds a fuller read of
        // it, so its projects are the fuller ones too — leave them alone.
        if (!result.changes) continue;
        months.add(report.period.key);
        rows++;
        clearProjects.run(report.period.key, source);
        for (const project of report.projects.slice(0, PROJECTS_PER_SOURCE)) {
          if (project.tokens <= 0) continue;
          insertProject.run(
            report.period.key,
            source,
            project.project.toWellFormed(),
            Math.round(project.tokens),
            project.cost,
            opts.generatedAt,
          );
          rows++;
        }
      }
    });
    tx();
    return { months: [...months].sort(), rows };
  } finally {
    db.close();
  }
}
