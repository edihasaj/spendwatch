// The Antigravity CLI (`agy`) session stores: one SQLite file per conversation, its usage held in
// protobuf blobs. The encoder below is the contract, reverse-engineered from real stores and written
// up in docs/gemini.md; every blob here is built from it, plus a corrupt row the collector must skip.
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
import { genBlob, makeStore, stepBlob, tag, trajBlob } from "./antigravity-store-fixture";

// ---- fixtures -----------------------------------------------------------------------

const SESSION = "1bf0a716-7ccd-4327-b641-da5dd1880d91";
const WORKSPACE = join(homedir(), "Projects", "alpha");
const T = 1_796_524_779; // a real `agy` step second, from a live store
const ACCOUNT = "user@example.com";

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

  test("the antigravity source carries Antigravity stores when no config names roots", () => {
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
      const status = discover({ sinceMs: 0, agents: new Set(["gemini"]) }).find((s) => s.id === "antigravity");
      expect(status?.present).toBe(true);
      expect(status?.files.map((file) => file.path)).toContain(join(conversations(home), `${SESSION}.db`));
      expect(status?.files.find((file) => file.source === "antigravity")).toMatchObject({ account: ACCOUNT });
      // The gemini status itself holds no Antigravity files: the two archive separately.
      const gemini = discover({ sinceMs: 0, agents: new Set(["gemini"]) }).find((s) => s.id === "gemini");
      expect(gemini?.files.some((file) => file.source === "antigravity")).toBe(false);
    } finally {
      if (previousConfig === undefined) delete process.env.SPENDWATCH_CONFIG;
      else process.env.SPENDWATCH_CONFIG = previousConfig;
      if (previousAntigravity === undefined) delete process.env.SPENDWATCH_ANTIGRAVITY_HOME;
      else process.env.SPENDWATCH_ANTIGRAVITY_HOME = previousAntigravity;
    }
  });
});
