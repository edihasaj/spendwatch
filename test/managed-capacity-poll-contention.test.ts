import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { CapacityPollStore } from "../src/capacity-poll";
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
