import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { Event } from "../src/parse";
import { MUSE_SERVED_FROM_MS, readOpencode } from "../src/opencode-usage";
import { tempDir } from "./tmp";

const START = Date.parse("2026-12-08T10:00:00Z");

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
  read.files.flatMap((file) => [...file.snapshot!()!.events].filter((event): event is Extract<Event, { t: "api" }> => event.t === "api"));

test("counts finished calls under the model id that was recorded, with each provider's calls in its own account", () => {
  const s = store();
  s.session("ses_a", START);
  s.call("m1", "ses_a", START + 1);
  s.call("m2", "ses_a", START + 2, { model: { id: "qwen3.8-flash-next", providerID: "qwen-local" } });
  s.call("paid", "ses_a", START + 3, { model: { id: "deepseek/deepseek-v4.1-flash", providerID: "or" }, cost: 0.0004 });
  s.call("running", "ses_a", START + 4, { tokens: undefined });
  s.call("prompt", "ses_a", START + 5, {}, "user");
  const read = readOpencode(s.path, 0);
  expect(read.files.map((file) => [file.key, file.source, file.account])).toEqual([
    ["opencode:ses_a:or", "opencode", "Unknown OpenRouter account"], ["opencode:ses_a", "opencode", "Local Qwen"],
  ]);
  expect(calls(read).map((event) => [event.requestId, event.model, event.costUsd])).toEqual([
    ["paid", "deepseek/deepseek-v4.1-flash", 0.0004], ["m1", "muse-glimmer-1.5", undefined], ["m2", "qwen3.8-flash-next", undefined],
  ]);
  expect(calls(read)[1]!.usage).toEqual({ input: 100, output: 25, cacheRead: 1000, cache5m: 0, cache1h: 0 });
  expect(JSON.stringify(read.files[0]!.snapshot!())).not.toContain("private answer");
});

test("counts the renamed local provider in the same account, beside the calls made under its first id", () => {
  const s = store();
  s.session("ses_a", START);
  s.call("m1", "ses_a", START + 1);
  s.call("m2", "ses_a", START + 2, { model: { id: "muse-glimmer-1.5", providerID: "dgx-spark" }, cost: 0.5 });
  const read = readOpencode(s.path, 0);
  expect(read.files.map((file) => [file.key, file.account])).toEqual([["opencode:ses_a:dgx-spark", "Local Qwen"], ["opencode:ses_a", "Local Qwen"]]);
  // Its value stays the estimate, whatever cost opencode stored.
  expect(calls(read).map((event) => [event.requestId, event.costUsd])).toEqual([["m2", undefined], ["m1", undefined]]);
});

test("reads only the calls inside the report's window", () => {
  const s = store();
  s.session("ses_a", START);
  s.call("before", "ses_a", START + 1);
  s.call("after", "ses_a", START + 10);
  expect(calls(readOpencode(s.path, 0)).map((event) => event.requestId)).toEqual(["before", "after"]);
  expect(calls(readOpencode(s.path, START + 5)).map((event) => event.requestId)).toEqual(["after"]);
  expect(readOpencode(s.path, START + 11).files).toEqual([]);
});

test("names a call after the model that answered while clients still used the earlier id", () => {
  const s = store(), old = { model: { id: "qwen3.8-flash-next", providerID: "qwen-local" } };
  s.session("ses_open", MUSE_SERVED_FROM_MS - 100);
  s.call("on_qwen", "ses_open", MUSE_SERVED_FROM_MS - 1, old);
  s.call("on_muse", "ses_open", MUSE_SERVED_FROM_MS, old);
  // A later return to Qwen keeps its own name.
  const later = Date.parse("2027-01-10T00:00:00Z");
  s.session("ses_later", later);
  s.call("back_on_qwen", "ses_later", later + 1, old);
  expect(Object.fromEntries(calls(readOpencode(s.path, 0)).map((event) => [event.requestId, event.model]))).toEqual({
    on_qwen: "qwen3.8-flash-next", on_muse: "muse-glimmer-1.5", back_on_qwen: "qwen3.8-flash-next",
  });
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
