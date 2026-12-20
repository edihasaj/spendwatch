import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { Event } from "../src/parse";
import { OPENCODE_COUNT_FROM_MS, readOpencode } from "../src/opencode-usage";
import { tempDir } from "./tmp";

const START = OPENCODE_COUNT_FROM_MS;

function store(): { path: string; db: Database; session: (id: string, created: number, directory?: string) => void; call: (id: string, session: string, at: number, over?: Record<string, unknown>, type?: string) => void } {
  const path = join(tempDir("opencode-"), "opencode.db");
  const db = new Database(path);
  db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER)");
  db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)");
  return {
    path, db,
    session: (id, created, directory = "/work/demo") => { db.run("INSERT INTO session_v2 VALUES (?,?,?)", [id, directory, created]); },
    call: (id, session, at, over = {}, type = "assistant") => {
      const data = { model: { id: "muse-glimmer-1.5", providerID: "qwen-local" }, content: [{ text: "private answer" }],
        tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 1000, write: 0 } }, ...over };
      db.run("INSERT OR REPLACE INTO session_message VALUES (?,?,?,?,?,?)", [id, session, type, at, at + 1, JSON.stringify(data)]);
    },
  };
}

const calls = (read: ReturnType<typeof readOpencode>): Array<Extract<Event, { t: "api" }>> =>
  read.files.flatMap((file) => file.snapshot!()!.events.filter((event): event is Extract<Event, { t: "api" }> => event.t === "api"));

test("counts finished calls to the self-hosted model under the id that was recorded, and nothing else", () => {
  const s = store();
  s.session("ses_a", START);
  s.call("m1", "ses_a", START + 1);
  s.call("m2", "ses_a", START + 2, { model: { id: "qwen3.8-flash-next", providerID: "qwen-local" } });
  s.call("paid", "ses_a", START + 3, { model: { id: "deepseek/deepseek-v4.1-flash", providerID: "or" } });
  s.call("running", "ses_a", START + 4, { tokens: undefined });
  s.call("prompt", "ses_a", START + 5, {}, "user");
  const read = readOpencode(s.path, 0);
  expect(read.files.map((file) => [file.key, file.source, file.account])).toEqual([["opencode:ses_a", "opencode", "Local Qwen"]]);
  expect(calls(read).map((event) => [event.requestId, event.model])).toEqual([["m1", "muse-glimmer-1.5"], ["m2", "qwen3.8-flash-next"]]);
  expect(calls(read)[0]!.usage).toEqual({ input: 100, output: 25, cacheRead: 1000, cache5m: 0, cache1h: 0 });
  expect(JSON.stringify(read.files[0]!.snapshot!())).not.toContain("private answer");
});

test("leaves days that were already reported unchanged, however far back the report reaches", () => {
  const s = store();
  s.session("ses_old", START - 10_000);
  s.call("before", "ses_old", START - 1);
  expect(readOpencode(s.path, 0).files).toEqual([]);
  s.call("after", "ses_old", START);
  expect(calls(readOpencode(s.path, 0)).map((event) => event.requestId)).toEqual(["after"]);
  expect(readOpencode(s.path, START + 1).files).toEqual([]);
});

test("does not count a fork's copied calls twice", () => {
  const s = store();
  s.session("ses_parent", START);
  s.call("p1", "ses_parent", START + 1);
  s.session("ses_fork", START + 100);
  s.call("copy", "ses_fork", START + 1);
  s.call("own", "ses_fork", START + 101);
  expect(calls(readOpencode(s.path, 0)).map((event) => event.requestId).sort()).toEqual(["own", "p1"]);
});

test("a running session reports its new calls, with a new version, on the next read", () => {
  const s = store();
  s.session("ses_a", START);
  s.call("m1", "ses_a", START + 1);
  const file = readOpencode(s.path, 0).files[0]!;
  const first = file.snapshot!()!;
  expect(file.snapshot!()!.version).toBe(first.version);
  s.call("m2", "ses_a", START + 2);
  const next = file.snapshot!()!;
  expect(next.version).not.toBe(first.version);
  expect(next.events).toHaveLength(3);
});

test("a missing, foreign or damaged store never throws", () => {
  expect(readOpencode("/nonexistent/opencode.db", 0)).toEqual({ files: [], unreadable: false });
  const other = join(tempDir("opencode-"), "other.db");
  new Database(other).run("CREATE TABLE x (id TEXT)");
  expect(readOpencode(other, 0)).toEqual({ files: [], unreadable: false });
  const junk = join(tempDir("opencode-"), "junk.db");
  require("node:fs").writeFileSync(junk, "not a database, only text that is long enough to be read as a header");
  expect(readOpencode(junk, 0)).toEqual({ files: [], unreadable: true });
});
