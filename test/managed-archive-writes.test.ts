import { describe, expect, test } from "bun:test";
import { Database as NativeDatabase } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { Report } from "../src/aggregate";
import { PgConnection, type PgParameter } from "../src/managed/libpq";
import { quoteIdentifier } from "../src/managed/sql-tokens";
import { monthPeriod } from "../src/periods";
import { writeMonthlySpend } from "../src/spend-history";
import { referenceWriteMonthlySpend } from "./archive-reference-writer";
import { archiveContents, DAY_MS, monthReport } from "./archive-write-fixtures";
import { tempDir } from "./tmp";

// The managed write path against the disposable PostgreSQL fixture (scripts/managed-fixture.ts). Each test gets its
// own database. Statements are counted at the libpq connection, so they are the ones actually sent.
const configPath = process.env.SPENDWATCH_TEST_PG_CONFIG;
const suite = configPath ? describe : describe.skip;
const bench = process.env.SPENDWATCH_ARCHIVE_BENCH === "1" ? test : test.skip;
const CLOSED = monthPeriod("2026-08").to;
/** The identifying columns of each archive table; `xmin` of a row changes exactly when it is written. */
const KEYS: Record<string, string> = {
  spend_report: "month, source", spend_month: "month, source", spend_month_project: "month, source, project",
  spend_token_day: "day, source, time_zone, model", spend_token_capture: "source, time_zone, month",
};
const MACHINES = ["studio", "macbook", "mini", "server"];
const AGENTS = ["codex", "claude", "copilot", "gemini", "pi", "opencode"];
const MONTHS = ["2026-07", "2026-08"];

async function fixture(run: (path: string, connection: Record<string, string>) => void): Promise<void> {
  const root = tempDir("spendwatch-archive-writes-");
  const prior = process.env.SPENDWATCH_MANAGED_DATABASE_CONFIG;
  const connection = JSON.parse(readFileSync(configPath!, "utf8")) as Record<string, string>;
  if (connection.host !== "127.0.0.1" || connection.port !== "15487") {
    throw new Error("Archive write tests require the owned loopback fixture");
  }
  const name = "spendwatch_test_" + randomBytes(8).toString("hex");
  const admin = new PgConnection(connection);
  try { admin.query("CREATE DATABASE " + quoteIdentifier(name)); }
  finally { admin.close(); }
  const path = join(root, "remote.db"), configuration = join(root, "managed.json");
  writeFileSync(configuration, JSON.stringify({ path, connection: { ...connection, dbname: name }, localFixture: true }), { mode: 0o600 });
  process.env.SPENDWATCH_MANAGED_DATABASE_CONFIG = configuration;
  try { run(path, { ...connection, dbname: name }); }
  finally {
    const cleanup = new PgConnection(connection);
    try { cleanup.query("DROP DATABASE " + quoteIdentifier(name) + " WITH (FORCE)"); }
    finally { cleanup.close(); }
    if (prior === undefined) delete process.env.SPENDWATCH_MANAGED_DATABASE_CONFIG;
    else process.env.SPENDWATCH_MANAGED_DATABASE_CONFIG = prior;
  }
}

/** Every machine's report for both months. `changed` gets a fuller read: more calls and other numbers. */
function fleet(machines: string[], changed?: string): Report[] {
  return machines.flatMap((machine) => AGENTS.flatMap((agent) => MONTHS.map((month) => monthReport(month, `${machine}:${agent}`,
    machine === changed ? { calls: 1_000, scale: 1.1, measuredAt: monthPeriod(month).from + 7_200_000 } : {}))));
}

/** The xmin of every stored row, keyed by its identity: a row whose version moved was written. */
function versions(connection: Record<string, string>): Map<string, string> {
  const pg = new PgConnection(connection);
  try {
    const found = new Map<string, string>();
    for (const [table, keys] of Object.entries(KEYS)) {
      for (const { version, ...identity } of pg.query(`SELECT ${keys}, xmin::text AS version FROM ${table}`).rows) {
        found.set(table + " " + JSON.stringify(identity, (_key, value) => (typeof value === "bigint" ? Number(value) : value)), String(version));
      }
    }
    return found;
  } finally { pg.close(); }
}

/** Identities of the rows that were written between two snapshots, including rows that did not exist before. */
function movedRows(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...after].filter(([key, version]) => before.get(key) !== version).map(([key]) => key);
}

function managedContents(connection: Record<string, string>): Record<string, string[]> {
  const pg = new PgConnection(connection);
  try { return archiveContents((table) => pg.query(`SELECT * FROM ${table}`).rows); }
  finally { pg.close(); }
}

function sqliteContents(path: string): Record<string, string[]> {
  const db = new NativeDatabase(path, { readonly: true, create: false });
  try { return archiveContents((table) => db.query<Record<string, unknown>, []>(`SELECT * FROM ${table}`).all()); }
  finally { db.close(); }
}

/** An archive written once in SQLite from the same reports: what the managed archive must hold. */
function freshSqlite(reports: Report[], generatedAt: number): Record<string, string[]> {
  const path = join(tempDir("spendwatch-archive-fresh-"), "fresh.db");
  writeMonthlySpend(path, reports, { generatedAt });
  return sqliteContents(path);
}

/** What the row-by-row reference writer stores for the same reports: the expected contents of the managed archive. */
function referenceContents(reports: Report[], generatedAt: number): Record<string, string[]> {
  const path = join(tempDir("spendwatch-archive-reference-"), "reference.db");
  referenceWriteMonthlySpend(path, reports, { generatedAt });
  return sqliteContents(path);
}

/** One August read for a source whose daily detail holds the given model names, each with its tokens on one day. */
function modelsOnOneDay(source: string, models: Array<[string, number]>): Report {
  const base = monthReport("2026-08", source, { calls: 900 });
  const totalTokens = models.reduce((sum, [, tokens]) => sum + tokens, 0);
  return { ...base, totalTokens, totalCost: totalTokens / 1_000_000,
    tokenDays: { timeZone: "UTC", measuredAt: base.period!.from + 3_600_000,
      rows: models.map(([model, tokens]) => ({ day: "2026-08-05", model, tokens })) } };
}

/**
 * Counts the statements the libpq connection sends while `run` executes. `delayMs` adds that much latency to every
 * statement, as a cross-cloud link does, so wall time reflects round trips rather than local speed.
 */
function measure<T>(run: () => T, delayMs = 0): { result: T; statements: number; ms: number } {
  const original = PgConnection.prototype.query;
  let statements = 0;
  PgConnection.prototype.query = function (this: PgConnection, sql: string, parameters: readonly PgParameter[] = []) {
    statements++;
    if (delayMs) Bun.sleepSync(delayMs);
    return original.call(this, sql, parameters);
  };
  const started = performance.now();
  try {
    const result = run();
    return { result, statements, ms: performance.now() - started };
  } finally {
    PgConnection.prototype.query = original;
  }
}

suite("managed archive write path", () => {
  test("an identical re-import moves no row version", async () => {
    await fixture((path, connection) => {
      writeMonthlySpend(path, fleet(MACHINES), { generatedAt: CLOSED + 2 * DAY_MS });
      const before = versions(connection);
      const again = writeMonthlySpend(path, fleet(MACHINES), { generatedAt: CLOSED + 3 * DAY_MS });

      expect(movedRows(before, versions(connection))).toEqual([]);
      expect(again).toEqual({ months: [], rows: 0 });
    });
  });

  test("a machine that changed moves its own rows and no one else's", async () => {
    await fixture((path, connection) => {
      writeMonthlySpend(path, fleet(MACHINES), { generatedAt: CLOSED + 2 * DAY_MS });
      const before = versions(connection);
      writeMonthlySpend(path, fleet(MACHINES, "macbook"), { generatedAt: CLOSED + 3 * DAY_MS });
      const moved = movedRows(before, versions(connection));

      expect(moved.length).toBeGreaterThan(0);
      expect(moved.every((key) => key.includes('"source":"macbook:'))).toBe(true);
    });
  });

  test("the managed archive ends with exactly the contents of a SQLite archive written once", async () => {
    await fixture((path, connection) => {
      const first = fleet(MACHINES);
      const changed = fleet(MACHINES, "macbook");
      // A partial re-read of one source, a day it lacks and a project it gained: the cases a merge must keep right.
      const index = changed.findIndex((report) => report.source === "macbook:claude" && report.period!.key === "2026-07");
      changed[index] = monthReport("2026-07", "macbook:claude", { calls: 1_000, scale: 1.2, missingDays: ["2026-07-03"],
        projects: [{ project: "alpha", tokens: 5_000, cost: 0.5 }], measuredAt: monthPeriod("2026-07").from + 7_200_000 });
      writeMonthlySpend(path, first, { generatedAt: CLOSED + 2 * DAY_MS });
      writeMonthlySpend(path, changed, { generatedAt: CLOSED + 3 * DAY_MS });

      expect(managedContents(connection)).toEqual(freshSqlite(changed, CLOSED + 3 * DAY_MS));
    });
  });

  test("a stored row that differs from its report is repaired on the next identical import", async () => {
    await fixture((path, connection) => {
      const reports = fleet(["studio"]);
      writeMonthlySpend(path, reports, { generatedAt: CLOSED + 2 * DAY_MS });
      const pg = new PgConnection(connection);
      try {
        pg.query("UPDATE spend_month SET tokens = tokens + 1 WHERE source = 'studio:codex' AND month = '2026-08'");
        pg.query("UPDATE spend_token_day SET tokens = tokens + 7 WHERE source = 'studio:codex' AND day = '2026-08-05' AND model = 'gpt-5.5'");
      } finally { pg.close(); }
      const before = versions(connection);
      writeMonthlySpend(path, fleet(["studio"]), { generatedAt: CLOSED + 3 * DAY_MS });

      const moved = movedRows(before, versions(connection));
      expect(moved.some((key) => key.includes('"source":"studio:codex"'))).toBe(true);
      expect(managedContents(connection)).toEqual(freshSqlite(reports, CLOSED + 3 * DAY_MS));
    });
  });

  test("a thinner re-read with the same days moves no row", async () => {
    await fixture((path, connection) => {
      writeMonthlySpend(path, [monthReport("2026-08", "studio:codex", { calls: 900 })], { generatedAt: 1 });
      const before = versions(connection);
      const thinner = writeMonthlySpend(path, [monthReport("2026-08", "studio:codex", { calls: 800 })], { generatedAt: 2 });

      expect(movedRows(before, versions(connection))).toEqual([]);
      expect(thinner.rows).toBe(0);
    });
  });

  test("statements: a changed report costs under 25, and an unchanged import costs the same whatever the archive holds", async () => {
    await fixture((path) => {
      const twoMachines = fleet(["studio", "macbook"]);
      const first = measure(() => writeMonthlySpend(path, twoMachines, { generatedAt: CLOSED + 2 * DAY_MS }));
      expect(first.statements / twoMachines.length).toBeLessThan(25);

      const small = measure(() => writeMonthlySpend(path, fleet(["studio", "macbook"]), { generatedAt: CLOSED + 3 * DAY_MS }));
      expect(small.result).toEqual({ months: [], rows: 0 });
      writeMonthlySpend(path, fleet(MACHINES), { generatedAt: CLOSED + 3 * DAY_MS });
      const large = measure(() => writeMonthlySpend(path, fleet(MACHINES), { generatedAt: CLOSED + 4 * DAY_MS }));
      expect(large.statements).toBe(small.statements);

      const oneChanged = measure(() => writeMonthlySpend(path, fleet(MACHINES, "server"), { generatedAt: CLOSED + 5 * DAY_MS }));
      const changedReports = AGENTS.length * MONTHS.length;
      expect((oneChanged.statements - large.statements) / changedReports).toBeLessThan(25);
    });
  });

  test("two lone-surrogate model names on one day import, stored as the reference writer stores them", async () => {
    await fixture((path, connection) => {
      // Both names store as U+FFFD, so they fold into one day row, as the row-by-row writer folds them.
      const reports = [modelsOnOneDay("studio:codex", [["\ud800", 10], ["\ud801", 20]])];
      writeMonthlySpend(path, reports, { generatedAt: CLOSED + 2 * DAY_MS });

      expect(managedContents(connection)).toEqual(referenceContents(reports, CLOSED + 2 * DAY_MS));
    });
  });

  test("a source name with a lone surrogate imports again without a unique violation", async () => {
    await fixture((path, connection) => {
      const reports = [monthReport("2026-08", "studio:\ud800", { calls: 900 })];
      writeMonthlySpend(path, reports, { generatedAt: CLOSED + 2 * DAY_MS });
      const again = writeMonthlySpend(path, reports, { generatedAt: CLOSED + 3 * DAY_MS });

      expect(again).toEqual({ months: [], rows: 0 });
      expect(managedContents(connection)).toEqual(referenceContents(reports, CLOSED + 2 * DAY_MS));
    });
  });

  bench("measures a fleet of four Macs against the archive with 5 ms per statement", async () => {
    await fixture((path) => {
      const delay = 5;
      const reports = fleet(MACHINES);
      const first = measure(() => writeMonthlySpend(path, reports, { generatedAt: CLOSED + 2 * DAY_MS }), delay);
      const identical = measure(() => writeMonthlySpend(path, fleet(MACHINES), { generatedAt: CLOSED + 3 * DAY_MS }), delay);
      const oneMachine = measure(() => writeMonthlySpend(path, fleet(MACHINES, "macbook"), { generatedAt: CLOSED + 4 * DAY_MS }), delay);
      const dayRows = reports.reduce((sum, report) => sum + report.tokenDays!.rows.length, 0);
      console.log("ARCHIVE_BENCH " + JSON.stringify({
        reports: reports.length, dayRows, delayMs: delay,
        first: { statements: first.statements, ms: Math.round(first.ms) },
        identical: { statements: identical.statements, ms: Math.round(identical.ms) },
        oneMachine: { statements: oneMachine.statements, ms: Math.round(oneMachine.ms) },
      }));
    });
  }, 300_000);
});
