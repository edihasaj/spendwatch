// The Antigravity CLI (`agy`) session stores: one SQLite file per conversation, its usage held in
// protobuf blobs. The encoder below is the contract, reverse-engineered from real stores and written
// up in docs/gemini.md; every blob here is built from it, plus a corrupt row the collector must skip.
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  collectAntigravity,
  defaultAntigravityHomes,
} from "../src/antigravity-usage";
import { antigravityAccountEmail } from "../src/gemini-credential";
import { discover } from "../src/sources";
import { UNKNOWN_GEMINI_ACCOUNT } from "../src/gemini";
import { projectFromCwd } from "../src/projects";
import type { Event } from "../src/parse";
import { tempDir } from "./tmp";

// ---- protobuf encoder (the test's half of the format) ------------------------------

const varint = (n: number | bigint): number[] => {
  const out: number[] = [];
  let value = BigInt(n);
  do {
    let byte = Number(value & 0x7fn);
    value >>= 7n;
    if (value) byte |= 0x80;
    out.push(byte);
  } while (value);
  return out;
};
const tag = (field: number, wire: number) => varint((field << 3) | wire);
const iv = (field: number, n: number) => [...tag(field, 0), ...varint(n)];
const ib = (field: number, bytes: number[]) => [...tag(field, 2), ...varint(bytes.length), ...bytes];
const it = (field: number, text: string) => ib(field, [...new TextEncoder().encode(text)]);
const ts = (sec: number, nanos = 0) => [...iv(1, sec), ...iv(2, nanos)];

/**
 * One `gen_metadata.data` blob: {4: turn id, 1: {4: usage (7: response id), 19: model, 20: labels}, 3: {28: model}}.
 * `response` defaults to the turn id; `null` leaves it out.
 */
function genBlob(options: {
  id: string;
  response?: string | null;
  lastStep?: number;
  model?: string;
  altModel?: string;
  input?: number;
  cache?: number;
  output?: number;
  split?: [number, number];
}): Uint8Array {
  const usage: number[] = [];
  if (options.input !== undefined) usage.push(...iv(2, options.input));
  if (options.cache !== undefined) usage.push(...iv(5, options.cache));
  if (options.output !== undefined) usage.push(...iv(3, options.output));
  if (options.split) usage.push(...iv(9, options.split[0]), ...iv(10, options.split[1]));
  const response = options.response === undefined ? options.id : options.response;
  if (response !== null) usage.push(...it(7, response));
  const inner: number[] = [];
  if (usage.length) inner.push(...ib(4, usage));
  if (options.model !== undefined) inner.push(...it(19, options.model));
  if (options.lastStep !== undefined) {
    inner.push(...ib(20, [...it(1, "used_claude"), ...it(2, "false")]));
    inner.push(...ib(20, [...it(1, "last_step_index"), ...it(2, String(options.lastStep))]));
  }
  const blob: number[] = [];
  if (options.altModel !== undefined) blob.push(...ib(3, it(28, options.altModel)));
  blob.push(...it(4, options.id));
  if (inner.length) blob.push(...ib(1, inner));
  return new Uint8Array(blob);
}

/** One `steps.metadata` blob: {12: generation id, 1: timestamp}. */
function stepBlob(genId: string, sec: number, nanos = 0): Uint8Array {
  return new Uint8Array([...ib(1, ts(sec, nanos)), ...it(12, genId)]);
}

/** The `trajectory_metadata_blob` row: {2: created, 7: workspace URI(s), or 1: {1: URI}}. */
function trajBlob(options: { workspace?: string; uriInField1?: boolean; createdSec?: number }): Uint8Array {
  const parts: number[] = [];
  if (options.createdSec !== undefined) parts.push(...ib(2, ts(options.createdSec)));
  if (options.workspace) {
    const uri = `file://${options.workspace}`;
    parts.push(...(options.uriInField1 ? ib(1, it(1, uri)) : it(7, uri)));
  }
  return new Uint8Array(parts);
}

// ---- fixtures -----------------------------------------------------------------------

const SESSION = "1bf0a716-7ccd-4327-b641-da5dd1880d91";
const WORKSPACE = join(homedir(), "Projects", "alpha");
const T = 1_796_524_779; // a real `agy` step second, from a live store
const ACCOUNT = "user@example.com";

interface StoreOptions {
  gens: Array<{ idx: number; blob: Uint8Array }>;
  steps?: Array<{ gen: string; sec: number; nanos?: number }>;
  traj?: Uint8Array;
  /** Keep the write-ahead log the WAL close leaves behind, so the reader must copy the store. */
  keepWal?: boolean;
}

function makeStore(path: string, options: StoreOptions): void {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INT)");
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB)");
  db.exec("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY DEFAULT 'main', data BLOB)");
  const gen = db.query("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)");
  for (const row of options.gens) gen.run(row.idx, row.blob, row.blob.length);
  const step = db.query("INSERT INTO steps (idx, metadata) VALUES (?, ?)");
  (options.steps ?? []).forEach((entry, index) => step.run(index, stepBlob(entry.gen, entry.sec, entry.nanos)));
  if (options.traj) db.query("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(options.traj);
  db.close();
  if (!options.keepWal) {
    for (const suffix of ["-wal", "-shm"]) if (existsSync(`${path}${suffix}`)) rmSync(`${path}${suffix}`);
  }
}

/** A home laid out as a direct `agy` run lays one out, sign-in file included. */
function agyHome(options: { token?: boolean } = {}): string {
  const home = tempDir("spendwatch-agy-home-");
  const dir = join(home, ".gemini", "antigravity-cli", "conversations");
  mkdirSync(dir, { recursive: true });
  if (options.token !== false) {
    const path = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    writeFileSync(path, JSON.stringify({
      token: { access_token: "secret-not-read", refresh_token: "secret-not-read", expiry: "2030-01-01T00:00:00Z" },
      id_token_email: ACCOUNT,
    }));
    chmodSync(path, 0o600); // the private read refuses anything group- or world-readable
  }
  return home;
}

function conversations(home: string): string {
  return join(home, ".gemini", "antigravity-cli", "conversations");
}

function collect(home: string, sinceMs = 0) {
  return collectAntigravity(home, "", sinceMs);
}

const apiEvents = (events: Event[]) => events.filter((e): e is Extract<Event, { t: "api" }> => e.t === "api");

// ---- the collector --------------------------------------------------------------------

describe("collectAntigravity", () => {
  test("bills each generation with its usage, model, step time, project and account", () => {
    const home = agyHome();
    makeStore(join(conversations(home), `${SESSION}.db`), {
      gens: [
        { idx: 0, blob: genBlob({ id: "g-1", model: "gemini-4-neon", input: 26348, output: 107, split: [105, 2] }) },
        { idx: 1, blob: genBlob({ id: "g-2", model: "gemini-4-neon", input: 9536, cache: 29107, output: 488 }) },
      ],
      // `g-1` has two steps: the earliest timestamp is its turn's time.
      steps: [{ gen: "g-1", sec: T, nanos: 159_688_000 }, { gen: "g-2", sec: T + 12 }, { gen: "g-1", sec: T + 99 }],
      traj: trajBlob({ workspace: WORKSPACE, createdSec: T }),
    });
    const files = collect(home);
    expect(files).toHaveLength(1);
    const file = files[0]!;
    expect(file.source).toBe("antigravity");
    expect(file.account).toBe(ACCOUNT);
    expect(file.project).toBe(projectFromCwd(WORKSPACE));
    expect(file.project).not.toBe("?");

    const events = [...file.events!()];
    expect(events[0]).toEqual({ t: "meta", sessionId: SESSION, project: file.project, ts: 0 });
    const calls = apiEvents(events);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      t: "api", sessionId: SESSION, requestId: "g-1", model: "gemini-4-neon", sidechain: false,
      ts: T * 1000 + 160, // 159688000 ns rounds up
      usage: { input: 26348, output: 107, cacheRead: 0, cache5m: 0, cache1h: 0 },
    });
    expect(calls[1]).toMatchObject({
      requestId: "g-2",
      // `.2` is fresh input and `.5` the cache read: they enter `Usage` apart, so the cache is priced cached.
      usage: { input: 9536, output: 488, cacheRead: 29107, cache5m: 0, cache1h: 0 },
    });
  });

  test("reads a store whose WAL needs replay through a private copy", () => {
    const home = agyHome();
    makeStore(join(conversations(home), `${SESSION}.db`), {
      gens: [{ idx: 0, blob: genBlob({ id: "g-1", model: "gemini-4-neon", input: 10, output: 3 }) }],
      steps: [{ gen: "g-1", sec: T }],
      traj: trajBlob({ workspace: WORKSPACE, createdSec: T }),
      keepWal: true, // the closed store keeps its log and loses its shared-memory file: a read-only open fails
    });
    expect(statSync(join(conversations(home), `${SESSION}.db-wal`)).isFile()).toBe(true);
    const calls = apiEvents([...collect(home)[0]!.events!()]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ requestId: "g-1", usage: { input: 10, output: 3, cacheRead: 0 } });
  });

  test("falls back through the alternative model fields to the default name", () => {
    const home = agyHome({ token: false });
    makeStore(join(conversations(home), "cascade-a.db"), {
      gens: [
        { idx: 0, blob: genBlob({ id: "a", altModel: "gemini-4-neon-high", input: 10, output: 1 }) },
        { idx: 1, blob: genBlob({ id: "b", input: 10, output: 1 }) },
        { idx: 2, blob: genBlob({ id: "c", model: "claude-sonnet-4-5", input: 10, output: 1 }) },
      ],
      traj: trajBlob({ workspace: WORKSPACE, uriInField1: true, createdSec: T }),
    });
    const files = collect(home);
    expect(files).toHaveLength(1);
    expect(files[0]!.account).toBe(UNKNOWN_GEMINI_ACCOUNT); // no sign-in file: never a guess
    const calls = apiEvents([...files[0]!.events!()]);
    expect(calls.map((call) => call.model)).toEqual(["gemini-4-neon-high", ANTIGRAVITY_DEFAULT_MODEL, "claude-sonnet-4-5"]);
    expect(calls.every((call) => call.ts === T * 1000)).toBe(true); // no steps: the trajectory's creation time
    expect(files[0]!.project).toBe(projectFromCwd(WORKSPACE)); // the URI also lives under data.1.1
  });

  test("bills one generation once and skips rows it cannot parse", () => {
    const home = agyHome();
    makeStore(join(conversations(home), `${SESSION}.db`), {
      gens: [
        { idx: 0, blob: genBlob({ id: "dup", model: "gemini-4-neon", input: 100, output: 5 }) },
        { idx: 1, blob: genBlob({ id: "dup", model: "gemini-4-neon", input: 9999, output: 999 }) }, // the same call again
        { idx: 2, blob: new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff]) }, // not a protobuf
        { idx: 3, blob: new Uint8Array([...tag(4, 2), 200, 1, 2]) }, // length says 200, only 2 bytes follow
        { idx: 4, blob: genBlob({ id: "no-usage" }) }, // an id that bills nothing
        { idx: 5, blob: genBlob({ id: "kept", model: "gemini-4-neon", input: 7, output: 2 }) },
      ],
      steps: [{ gen: "kept", sec: T }],
      traj: trajBlob({ workspace: WORKSPACE, createdSec: T }),
    });
    const calls = apiEvents([...collect(home)[0]!.events!()]);
    expect(calls.map((call) => call.requestId)).toEqual(["dup", "kept"]);
    expect(calls[0]).toMatchObject({ usage: { input: 100, output: 5 } }); // the first row wins
  });

  // Regression: `.4` names the user turn, not the call. A real store held 47 calls under 5 turn ids, and keying
  // on it billed one call per turn.
  test("bills every call of one turn, keyed by response id and timed by its own last step", () => {
    const home = agyHome();
    makeStore(join(conversations(home), `${SESSION}.db`), {
      gens: [
        { idx: 0, blob: genBlob({ id: "turn-1", response: "r-a", lastStep: 1, model: "gemini-4-neon", input: 10, cache: 100, output: 1 }) },
        { idx: 1, blob: genBlob({ id: "turn-1", response: "r-b", lastStep: 3, model: "gemini-4-neon", input: 20, cache: 200, output: 2 }) },
        { idx: 2, blob: genBlob({ id: "turn-1", response: null, model: "gemini-4-neon", input: 30, output: 3 }) },
        { idx: 3, blob: genBlob({ id: "turn-1", response: null, model: "gemini-4-neon", input: 40, output: 4 }) },
      ],
      steps: [
        { gen: "turn-1", sec: T }, { gen: "turn-1", sec: T + 5 }, { gen: "turn-1", sec: T + 9 }, { gen: "turn-1", sec: T + 20 },
      ],
      traj: trajBlob({ workspace: WORKSPACE, createdSec: T - 100 }),
    });
    const calls = apiEvents([...collect(home)[0]!.events!()]);
    expect(calls.map((call) => call.requestId)).toEqual(["r-a", "r-b", "turn-1:2", "turn-1:3"]);
    expect(calls.map((call) => call.usage.input)).toEqual([10, 20, 30, 40]);
    // r-a ends on step 1, r-b on step 3; the calls naming no step take the turn's first step.
    expect(calls.map((call) => call.ts)).toEqual([(T + 5) * 1000, (T + 20) * 1000, T * 1000, T * 1000]);
  });

  test("sums the response and thinking split when the total is absent", () => {
    const home = agyHome();
    makeStore(join(conversations(home), `${SESSION}.db`), {
      gens: [{ idx: 0, blob: genBlob({ id: "s", model: "gemini-4-neon", input: 4, split: [612, 223] }) }],
      traj: trajBlob({ createdSec: T }),
    });
    const calls = apiEvents([...collect(home)[0]!.events!()]);
    expect(calls[0]).toMatchObject({ usage: { input: 4, output: 835, cacheRead: 0 } });
    expect(collect(home)[0]!.project).toBe("?"); // a trajectory naming no workspace stays unnamed
  });

  test("skips stores older than the window, fresh ones by either file", () => {
    const home = agyHome();
    const old = join(conversations(home), "old-session.db");
    const recent = join(conversations(home), "recent-session.db");
    const blob = genBlob({ id: "x", model: "gemini-4-neon", input: 5, output: 1 });
    makeStore(old, { gens: [{ idx: 0, blob }], traj: trajBlob({ createdSec: T }) });
    makeStore(recent, { gens: [{ idx: 0, blob }], traj: trajBlob({ createdSec: T }) });
    const past = new Date(Date.now() - 86_400_000).getTime() / 1000;
    for (const path of [old, `${old}-wal`]) if (existsSync(path)) utimesSync(path, past, past);
    const files = collect(home, Date.now() - 3_600_000);
    expect(files.map((file) => file.path)).toEqual([recent]);
  });

  test("collects from every T3 provider directory and the personal home", () => {
    const base = tempDir("spendwatch-agy-base-");
    const t3Home = join(base, ".t3", "userdata", "providers", "antigravity", "deadbeef", "antigravity-acp");
    mkdirSync(join(t3Home, "conversations"), { recursive: true });
    writeFileSync(join(t3Home, "antigravity-oauth-token"), JSON.stringify({
      token: { access_token: "secret-not-read" }, id_token_email: "t3@example.com",
    }));
    chmodSync(join(t3Home, "antigravity-oauth-token"), 0o600);
    const blob = genBlob({ id: "t", model: "gemini-4-hydrogen", input: 11, output: 4 });
    makeStore(join(t3Home, "conversations", "cascade-t3.db"), { gens: [{ idx: 0, blob }], traj: trajBlob({ createdSec: T }) });
    // An unknown profile directory without a conversations dir is not a home.
    mkdirSync(join(base, ".t3", "userdata", "providers", "antigravity", "cafebabe", "antigravity-acp"), { recursive: true });

    expect(defaultAntigravityHomes(base)).toEqual([t3Home, base]);
    expect(antigravityAccountEmail(t3Home)).toBe("t3@example.com");

    const files = defaultAntigravityHomes(base).flatMap((home) => collectAntigravity(home, "", 0));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ source: "antigravity", account: "t3@example.com" });
    const calls = apiEvents([...files[0]!.events!()]);
    expect(calls[0]).toMatchObject({ sessionId: "cascade-t3", requestId: "t", model: "gemini-4-hydrogen" });
  });

  test("the gemini source carries Antigravity stores when no config names roots", () => {
    const home = agyHome();
    makeStore(join(conversations(home), `${SESSION}.db`), {
      gens: [{ idx: 0, blob: genBlob({ id: "d", model: "gemini-4-neon", input: 40, output: 6 }) }],
      traj: trajBlob({ workspace: WORKSPACE, createdSec: T }),
    });
    const previousConfig = process.env.SPENDWATCH_CONFIG;
    const previousAntigravity = process.env.SPENDWATCH_ANTIGRAVITY_HOME; // the preload points it at an empty home
    process.env.SPENDWATCH_CONFIG = join(home, "no-config.json"); // no roots anywhere under this config
    process.env.SPENDWATCH_ANTIGRAVITY_HOME = home;
    try {
      const status = discover({ sinceMs: 0, agents: new Set(["gemini"]) }).find((s) => s.id === "gemini");
      expect(status?.present).toBe(true);
      expect(status?.files.map((file) => file.path)).toContain(join(conversations(home), `${SESSION}.db`));
      expect(status?.files.find((file) => file.source === "antigravity")).toMatchObject({ account: ACCOUNT });
    } finally {
      if (previousConfig === undefined) delete process.env.SPENDWATCH_CONFIG;
      else process.env.SPENDWATCH_CONFIG = previousConfig;
      if (previousAntigravity === undefined) delete process.env.SPENDWATCH_ANTIGRAVITY_HOME;
      else process.env.SPENDWATCH_ANTIGRAVITY_HOME = previousAntigravity;
    }
  });
});
