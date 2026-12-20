import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { Report } from "../src/aggregate";
import { CapacityPollStore } from "../src/capacity-poll";
import { Database } from "../src/database";
import { ManagedDatabaseError, PgConnection } from "../src/managed/libpq";
import { quoteIdentifier } from "../src/managed/sql-tokens";
import { writeSnapshot } from "../src/db";
import { tempDir } from "./tmp";

const configPath = process.env.SPENDWATCH_TEST_PG_CONFIG;
const suite = configPath ? describe : describe.skip;
const IMPORT_ROWS = 60_000;
const POLL_LOCK_BUDGET_MS = 500;

async function fixture(run: (path: string, connection: Record<string, string>) => Promise<void>): Promise<void> {
  const root = tempDir("spendwatch-report-import-contention-");
  const prior = process.env.SPENDWATCH_MANAGED_DATABASE_CONFIG;
  const connection = JSON.parse(readFileSync(configPath!, "utf8")) as Record<string, string>;
  if (connection.host !== "127.0.0.1" || connection.port !== "15487") {
    throw new Error("Report import contention tests require the owned loopback fixture");
  }
  const name = "spendwatch_test_" + randomBytes(8).toString("hex");
  const admin = new PgConnection(connection);
  try { admin.query("CREATE DATABASE " + quoteIdentifier(name)); }
  finally { admin.close(); }
  const path = join(root, "remote.db"), configuration = join(root, "managed.json");
  writeFileSync(configuration, JSON.stringify({
    path, connection: { ...connection, dbname: name }, localFixture: true,
  }), { mode: 0o600 });
  process.env.SPENDWATCH_MANAGED_DATABASE_CONFIG = configuration;
  try { await run(path, { ...connection, dbname: name }); }
  finally {
    const cleanup = new PgConnection(connection);
    try { cleanup.query("DROP DATABASE " + quoteIdentifier(name) + " WITH (FORCE)"); }
    finally { cleanup.close(); }
    if (prior === undefined) delete process.env.SPENDWATCH_MANAGED_DATABASE_CONFIG;
    else process.env.SPENDWATCH_MANAGED_DATABASE_CONFIG = prior;
  }
}

function largeReport(rows: number, finalModel = "gpt-fixture"): Report {
  return {
    source: "studio:codex", totalTokens: rows, totalCost: 0, apiCalls: rows, sessions: 1,
    tools: [{ name: "read", calls: rows, argTok: 0, resultTok: rows, ctxCost: 0,
      samples: Array.from({ length: rows }, (_, index) => ({ detail: `sample-${index}`, count: 1, resultTok: 1 })) }],
    bash: [], deep: [], targets: [], prompts: [], projects: [], accounts: [],
    models: [{ model: finalModel, calls: rows, inTok: rows, outTok: 0,
      cacheReadTok: 0, cacheWriteTok: 0, cost: 0 }],
  };
}

async function waitForWriterLock(connection: Record<string, string>): Promise<void> {
  const probe = new PgConnection(connection);
  const deadline = Date.now() + 10_000;
  try {
    while (Date.now() < deadline) {
      const row = probe.query<{ held: boolean }, []>(`
        SELECT EXISTS (
          SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING(pid)
          WHERE l.locktype='advisory' AND l.granted AND a.datname=current_database()
        ) AS held
      `).rows[0];
      if (row?.held) return;
      await Bun.sleep(2);
    }
  } finally { probe.close(); }
  throw new Error("Report import did not acquire the managed writer lock");
}

suite("managed report import under capacity polling", () => {
  test("large normalized imports release the writer lock between batches and resume without duplicates", async () => {
    await fixture(async (path, connection) => {
      const legacy = new Database(path);
      legacy.exec(`
        CREATE TABLE runs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER, generated_at TEXT, day_span INTEGER, total_cost REAL
        );
        CREATE TABLE _spendwatch_snapshot_receipts(
          id TEXT PRIMARY KEY,run_id INTEGER NOT NULL,row_count INTEGER NOT NULL
        );
      `);
      legacy.close();
      const reportPath = path + ".report.json";
      const report = largeReport(IMPORT_ROWS);
      const key = "b".repeat(64);
      writeFileSync(reportPath, JSON.stringify({ report, opts: { generatedAt: 1000, days: 30, idempotencyKey: key } }));
      const child = Bun.spawn([process.execPath, "-e", [
        `import { readFileSync } from "node:fs";`,
        `import { writeSnapshot } from ${JSON.stringify(join(import.meta.dir, "..", "src", "db.ts"))};`,
        `const { report, opts } = JSON.parse(readFileSync(${JSON.stringify(reportPath)}, "utf8"));`,
        `console.log("import-started");`,
        `console.log(JSON.stringify(writeSnapshot(${JSON.stringify(path)}, [report], opts)));`,
      ].join("\n")], { env: process.env, stdout: "pipe", stderr: "pipe" });
      const stdout = new Response(child.stdout).text();
      const exited = child.exited;
      const polls = new CapacityPollStore(path);
      polls.db.exec(`PRAGMA busy_timeout=${POLL_LOCK_BUDGET_MS}`);
      const failures: string[] = [];
      let answered = 0;
      try {
        await waitForWriterLock(connection);
        let done = false;
        void exited.then(() => { done = true; });
        for (let index = 0; !done; index++) {
          try {
            const { lease } = polls.claim("codex", `poll-${index}@example.com`);
            // Polls have a lock of their own, so a second archive writer proves that each batch releases the archive's.
            polls.db.exec("BEGIN");
            polls.db.exec("COMMIT");
            if (lease) answered++;
          } catch (error) {
            failures.push(error instanceof ManagedDatabaseError ? error.code : String(error));
          }
          await Bun.sleep(5);
        }
      } finally { polls.close(); }
      const code = await exited;
      const output = await stdout;
      const stderr = await new Response(child.stderr).text();
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(output.trim().split("\n").slice(-1)[0]).toBe(JSON.stringify({ runId: 1, rows: IMPORT_ROWS + 2 }));
      expect(answered).toBeGreaterThan(0);
      expect(failures).toEqual([]);

      const retryKey = "c".repeat(64);
      const stopFunction = "spendwatch_fixture_reject_model";
      const stopTrigger = "spendwatch_fixture_reject_model_trigger";
      const admin = new PgConnection(connection);
      try {
        admin.query(`CREATE FUNCTION ${quoteIdentifier(stopFunction)}() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.model = 'fixture-stop' THEN RAISE EXCEPTION 'fixture stop'; END IF;
            RETURN NEW;
          END;
        $$`);
        admin.query(`CREATE TRIGGER ${quoteIdentifier(stopTrigger)} BEFORE INSERT ON models
          FOR EACH ROW EXECUTE FUNCTION ${quoteIdentifier(stopFunction)}()`);
      } finally { admin.close(); }

      const retryReport = largeReport(1_000, "fixture-stop");
      expect(() => writeSnapshot(path, [retryReport], {
        generatedAt: 2000, days: 30, idempotencyKey: retryKey,
      })).toThrow();
      const incomplete = new Database(path);
      try {
        expect(incomplete.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM samples").get()?.n).toBe(IMPORT_ROWS + 1_000);
        expect(incomplete.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM runs WHERE complete=1").get()?.n).toBe(1);
      } finally { incomplete.close(); }

      const cleanup = new PgConnection(connection);
      try {
        cleanup.query(`DROP TRIGGER ${quoteIdentifier(stopTrigger)} ON models`);
        cleanup.query(`DROP FUNCTION ${quoteIdentifier(stopFunction)}()`);
      } finally { cleanup.close(); }
      const retry = writeSnapshot(path, [retryReport], {
        generatedAt: 2000, days: 30, idempotencyKey: retryKey,
      });
      const second = writeSnapshot(path, [retryReport], {
        generatedAt: 3000, days: 7, idempotencyKey: retryKey,
      });
      const db = new Database(path);
      try {
        expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM samples").get()?.n).toBe(IMPORT_ROWS + 1_000);
        expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM models WHERE model='fixture-stop'").get()?.n).toBe(1);
        expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM runs WHERE complete=1").get()?.n).toBe(2);
      } finally { db.close(); }
      expect(second).toEqual(retry);
    });
  }, 240_000);
});
