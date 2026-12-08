// The `antigravity_signin` table on both engines: the same rows come back from native SQLite and from the managed
// PostgreSQL backend, keyed on (provider, device, profile). Like test/managed-gateway-archive.test.ts, it needs the owned
// loopback PostgreSQL fixture (SPENDWATCH_TEST_PG_CONFIG) and is skipped everywhere else. Run it with
// `bun run test:managed-contention` on a machine that has Docker, or it reports as skipped.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { PgConnection } from "../src/managed/libpq";
import { quoteIdentifier } from "../src/managed/sql-tokens";
import { CapacityPollStore } from "../src/capacity-poll";
import { freshSignInStates, recordSignInState } from "../src/antigravity-signin-store";

const configPath = process.env.SPENDWATCH_TEST_PG_CONFIG;
const suite = configPath ? describe : describe.skip;
const NOW = Date.parse("2026-12-08T10:00:00Z");
const JOIN = "edi@joinfella.com";
const GMAIL = "edihasaj@gmail.com";

/** Runs `run` against a fresh SQLite file, then against a fresh managed database named for this run. */
function fixture<T>(run: (path: string) => T): { sqlite: T; postgres: T } {
  const root = mkdtempSync(join(tmpdir(), "spendwatch-pg-signin-"));
  const prior = process.env.SPENDWATCH_MANAGED_DATABASE_CONFIG;
  delete process.env.SPENDWATCH_MANAGED_DATABASE_CONFIG;
  try {
    const sqlite = run(join(root, "sqlite.db"));
    const connection = JSON.parse(readFileSync(configPath!, "utf8")) as Record<string, string>;
    // Same guard as the other managed fixture tests: the owned loopback fixture
    // names its own database (`spendwatch_fixture_<token>`), so only host and
    // port identify it.
    if (connection.host !== "127.0.0.1" || connection.port !== "15487") {
      throw new Error("Business tests require the owned loopback fixture");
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
    return { sqlite, postgres: run(path) };
  } finally {
    if (prior === undefined) delete process.env.SPENDWATCH_MANAGED_DATABASE_CONFIG;
    else process.env.SPENDWATCH_MANAGED_DATABASE_CONFIG = prior;
  }
}

const state = (overrides: Record<string, unknown> = {}) => ({
  provider: "gemini", device: "studio", profile: "secondary", account: JOIN, signedInAs: GMAIL, state: "swapped",
  checkedAt: new Date(NOW).toISOString(), ...overrides,
});

suite("antigravity sign-in state on both engines", () => {
  test("two devices' states for one profile are stored, replaced and read back the same on both engines", () => {
    const result = fixture((path) => {
      const polls = new CapacityPollStore(path);
      try {
        recordSignInState(polls.db, state(), NOW);
        recordSignInState(polls.db, state({ device: "macbook", state: "healthy", signedInAs: undefined }), NOW);
        recordSignInState(polls.db, state({ checkedAt: new Date(NOW - 60_000).toISOString() }), NOW);
        return freshSignInStates(polls.db, NOW)
          .map((item) => [item.device, item.profile, item.state, item.signedInAs ?? null])
          .sort();
      } finally {
        polls.close();
      }
    });
    expect(result.postgres).toEqual(result.sqlite);
    expect(result.sqlite).toEqual([["macbook", "secondary", "healthy", null], ["studio", "secondary", "swapped", GMAIL]]);
  });
});
