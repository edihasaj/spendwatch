import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { freshSignInStates, recordSignInState } from "../src/antigravity-signin-store";
import { CapacityPollStore, handleCapacityPoll } from "../src/capacity-poll";
import { recordPollReading } from "../src/capacity-poll-history";
import { Database } from "../src/database";
import { ManagedDatabaseError, PgConnection } from "../src/managed/libpq";
import { quoteIdentifier } from "../src/managed/sql-tokens";
import { tempDir } from "./tmp";

const configPath = process.env.SPENDWATCH_TEST_PG_CONFIG;
const suite = configPath ? describe : describe.skip;

// A history import is the writer that holds the shared lock for longest in production. This
// file is large enough that, under the old single-transaction import, a poll overlapping it
// waits longer than the fixture's lock budget.
const HISTORY_ROWS = 60_000;
// The production poll waits 10 s for the writer lock. The fixture scales that budget down
// so the same condition completes quickly. Chunks of the import must finish well inside it.
const POLL_LOCK_BUDGET_MS = 500;

/** One disposable database on the owned loopback fixture, with the managed config pointed at it. */
async function fixture(run: (path: string, connection: Record<string, string>) => Promise<void>): Promise<void> {
  const root = tempDir("spendwatch-capacity-poll-contention-");
  const prior = process.env.SPENDWATCH_MANAGED_DATABASE_CONFIG;
  const connection = JSON.parse(readFileSync(configPath!, "utf8")) as Record<string, string>;
  if (connection.host !== "127.0.0.1" || connection.port !== "15487") {
    throw new Error("Capacity poll contention tests require the owned loopback fixture");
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

function historyFile(path: string): string {
  const start = Date.parse("2026-08-01T00:00:00Z");
  const lines = Array.from({ length: HISTORY_ROWS }, (_, index) => JSON.stringify({
    provider: "codex", account: "history@example.com", device: "studio", source: "history",
    sampledAt: new Date(start + index * 1_000).toISOString(), plan: "Pro",
    windows: [{ kind: "session", usedPercent: index % 101, windowMinutes: 300 }],
  }));
  writeFileSync(path, lines.join("\n"));
  return path;
}

suite("managed capacity poll under a large history import", () => {
  test("polls are answered while the history import commits, without a 55P03 rejection", async () => {
    await fixture(async (path) => {
      const input = historyFile(join(path, "..", "history.jsonl"));
      const polls = new CapacityPollStore(path);
      // Give this poll the same short writer-lock budget the fixture uses.
      polls.db.exec(`PRAGMA busy_timeout=${POLL_LOCK_BUDGET_MS}`);
      // The child runs the production import (src/capacity-db.ts) against the same managed database.
      const child = Bun.spawn([process.execPath, "-e", [
        `import { importCapacityHistory } from ${JSON.stringify(join(import.meta.dir, "..", "src", "capacity-db.ts"))};`,
        `const result = importCapacityHistory(${JSON.stringify(path)}, [${JSON.stringify(input)}]);`,
        "console.log(JSON.stringify(result));",
      ].join("\n")], { env: process.env, stdout: "pipe", stderr: "pipe" });
      let childDone = false;
      const exited = child.exited.then((code) => { childDone = true; return code; });
      const failures: string[] = [];
      let answered = 0;
      try {
        for (let index = 0; !childDone; index++) {
          try {
            // Each poll reserves a new account, so every call is a real capacity_poll write.
            const claim = polls.claim("codex", `poll-${index}@example.com`);
            if (claim.lease) answered++;
          } catch (error) {
            failures.push(error instanceof ManagedDatabaseError ? error.code : String(error));
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      } finally { polls.close(); }
      const code = await exited;
      const stdout = await new Response(child.stdout).text();
      const stderr = await new Response(child.stderr).text();
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(JSON.parse(stdout.trim())).toEqual({ inserted: HISTORY_ROWS, accepted: HISTORY_ROWS });
      // The polls must overlap the import, or this test would prove nothing.
      expect(answered).toBeGreaterThan(0);
      expect(failures).toEqual([]);
    });
  }, 120_000);
});

function reading(account: string, updatedAt: string) {
  return {
    provider: "codex", account,
    usage: { primary: { usedPercent: 40, windowMinutes: 300, resetsAt: "2026-12-20T18:00:00Z" }, updatedAt },
  };
}

function heldAdvisoryLocks(connection: Record<string, string>): number {
  const probe = new PgConnection(connection);
  try {
    return Number(probe.query(`SELECT count(*) AS held FROM pg_locks l JOIN pg_stat_activity a USING(pid)
      WHERE l.locktype='advisory' AND l.granted AND a.datname=current_database()`).rows[0]!.held);
  } finally { probe.close(); }
}

suite("managed coordinator writes while an archive upload holds the writer lock", () => {
  // `report --sqlite` writes a whole upload of months in one transaction, which took minutes in production
  // and refused every quota poll meanwhile (SPENDWATCH-4).
  test("polls, published readings and sign-in states are stored, and only the history row is skipped", async () => {
    await fixture(async (path, connection) => {
      const polls = new CapacityPollStore(path);
      polls.db.exec(`PRAGMA busy_timeout=${POLL_LOCK_BUDGET_MS}`);
      const post = (action: string, body: unknown) => handleCapacityPoll(new Request(
        `http://127.0.0.1/api/capacity/poll/${action}`, { method: "POST", body: JSON.stringify(body) },
      ), polls, (store, snapshot) => recordPollReading(store.db, snapshot));
      const historyRows = () => Number(polls.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM capacity_history").get()!.n);
      const account = "upload@example.com", now = Date.now();
      // The first reading creates the history schema before the upload starts, as on the running server.
      expect((await post("publish", { provider: "codex", account, snapshot: reading(account, new Date(now - 60_000).toISOString()) })).status).toBe(200);
      const before = historyRows();
      const upload = new Database(path);
      upload.exec("BEGIN");
      try {
        const claim = await (await post("claim", { provider: "codex", account })).json() as { lease?: string };
        expect(typeof claim.lease).toBe("string");
        const completed = await post("complete", {
          provider: "codex", account, lease: claim.lease, snapshot: reading(account, new Date(now).toISOString()),
        });
        expect([completed.status, await completed.json()]).toEqual([200, { ok: true }]);
        recordSignInState(polls.db, {
          provider: "gemini", device: "studio", profile: "secondary", account, state: "healthy",
          checkedAt: new Date(now).toISOString(),
        }, now);
        expect(freshSignInStates(polls.db, now)).toHaveLength(1);
        expect(polls.cached("codex", account)?.usage?.updatedAt).toBe(new Date(now).toISOString());
        expect(historyRows()).toBe(before);
      } finally { upload.exec("COMMIT"); upload.close(); }
      // Each lock was released under its own key, so the next reading reaches the history again.
      expect(heldAdvisoryLocks(connection)).toBe(0);
      await post("publish", { provider: "codex", account, snapshot: reading(account, new Date(now + 60_000).toISOString()) });
      expect(historyRows()).toBeGreaterThan(before);
      polls.close();
    });
  }, 60_000);

  test("two coordinators still take turns", async () => {
    await fixture(async (path, connection) => {
      const polls = new CapacityPollStore(path);
      polls.db.exec(`PRAGMA busy_timeout=${POLL_LOCK_BUDGET_MS}`);
      const other = new PgConnection(connection);
      try {
        other.query("SELECT pg_advisory_lock(hashtextextended(current_database(),193765))");
        expect(() => polls.claim("codex", "turns@example.com")).toThrow(ManagedDatabaseError);
        other.query("SELECT pg_advisory_unlock(hashtextextended(current_database(),193765))");
        expect(polls.claim("codex", "turns@example.com").lease).toBeString();
      } finally { other.close(); polls.close(); }
    });
  }, 60_000);
});
