// Each Antigravity call is credited to the account its own `agy` process was signed in as at that time, read from the
// process's log. The stores and the sign-in file hold no such history, so these tests build whole homes (stores, sign-in
// files, logs), run the collector, and check the account each call ends up under in the report. Synthetic data only.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Aggregator } from "../src/aggregate";
import { collectAntigravity } from "../src/antigravity-usage";
import { UNKNOWN_GEMINI_ACCOUNT } from "../src/gemini";
import type { Event } from "../src/parse";
import type { SourceFile } from "../src/sources";
import { glog, localAt, logName, signInLine, writeLogs } from "./antigravity-log-fixture";
import { genBlob, makeStore } from "./antigravity-store-fixture";
import { tempDir } from "./tmp";

const FILE_EMAIL = "file@example.com"; // what the sign-in file says; it must not decide any call here
const ALPHA = "alpha@example.com";
const BETA = "beta@example.com";
const SESSION_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const SESSION_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const SESSION_C = "cccccccc-0000-4000-8000-00000000000c";
const SESSION_D = "dddddddd-0000-4000-8000-00000000000d";

/** A T3 Antigravity provider home (`antigravity-acp`) with a sign-in file (unless `token` is null) and these logs. */
function t3Home(logs: Record<string, string>, token: string | null = FILE_EMAIL): string {
  const home = join(tempDir("antigravity-attribution-base-"), ".t3", "userdata", "providers", "antigravity", "feedface", "antigravity-acp");
  mkdirSync(join(home, "conversations"), { recursive: true });
  if (token !== null) signIn(join(home, "antigravity-oauth-token"), token);
  writeLogs(join(home, "log"), logs);
  return home;
}

/** A personal `agy` run's home: `<base>/.gemini/antigravity-cli`, with these logs and no sign-in file. */
function directHome(logs: Record<string, string>): string {
  const base = tempDir("antigravity-attribution-direct-");
  const store = join(base, ".gemini", "antigravity-cli");
  mkdirSync(join(store, "conversations"), { recursive: true });
  writeLogs(join(store, "log"), logs);
  return base;
}

function signIn(path: string, email: string): void {
  writeFileSync(path, JSON.stringify({ token: { access_token: "secret-not-read", expiry: "2030-01-01T00:00:00Z" }, id_token_email: email }));
  chmodSync(path, 0o600);
}

/** A conversation store (`<session>.db`) holding one call per entry, each timed at its own instant. */
function conversation(home: string, session: string, calls: Array<{ id: string; at: Date }>): void {
  const dir = join(home, ...(home.endsWith("antigravity-acp") ? [] : [".gemini", "antigravity-cli"]), "conversations");
  makeStore(join(dir, `${session}.db`), {
    gens: calls.map((call, idx) => ({ idx, blob: genBlob({ id: call.id, model: "gemini-4-neon", input: 100, output: 10 }) })),
    steps: calls.map((call) => ({ gen: call.id, sec: Math.floor(call.at.getTime() / 1000) })),
  });
}

const collect = (home: string): SourceFile[] => collectAntigravity(home, "", 0);

const apiEvents = (file: SourceFile): Array<Extract<Event, { t: "api" }>> =>
  [...file.events!()].filter((e): e is Extract<Event, { t: "api" }> => e.t === "api");

/** The account each call was credited to by the log, in call order; undefined where no log covered the call. */
const credited = (files: SourceFile[]): Array<string | undefined> =>
  files.flatMap((file) => apiEvents(file).map((e) => e.accountAttribution?.account));

/** Calls per account, as the report lists them. */
function reportedCalls(files: SourceFile[]): Record<string, number> {
  const agg = new Aggregator();
  for (const file of files) {
    const fold = agg.stream(file.key ?? file.path, file.project, file.source, file.account, file.accountBasis);
    for (const event of file.events!()) fold(event);
  }
  return Object.fromEntries(agg.report().accounts.map((row) => [row.account, row.calls]));
}

describe("Antigravity calls, credited by the process that made them", () => {
  test("a swapped profile (A, then B, then A) credits each call to the account live at its time", () => {
    const home = t3Home({
      [logName(localAt(9, 0))]: signInLine(localAt(9, 0), ALPHA) + glog(localAt(10, 0), "last"),
      [logName(localAt(11, 0), "acp-server", 2)]: signInLine(localAt(11, 0), BETA) + glog(localAt(12, 0), "last"),
      [logName(localAt(13, 0), "acp-server", 3)]: signInLine(localAt(13, 0), ALPHA) + glog(localAt(14, 0), "last"),
    });
    conversation(home, SESSION_A, [
      { id: "a1", at: localAt(9, 30) },
      { id: "b1", at: localAt(11, 30) },
      { id: "a2", at: localAt(13, 30) },
    ]);
    const files = collect(home);
    expect(files).toHaveLength(1);
    expect(credited(files)).toEqual([ALPHA, BETA, ALPHA]);
    // The file's own label is unchanged; only the calls it holds are re-credited.
    expect(files[0]!.account).toBe(FILE_EMAIL);
    expect(reportedCalls(files)).toEqual({ [ALPHA]: 2, [BETA]: 1 });
  });

  test("a call no log covers keeps the sign-in file's account, as before", () => {
    const home = t3Home({
      [logName(localAt(9, 0))]: signInLine(localAt(9, 0), ALPHA) + glog(localAt(10, 0), "last"),
    });
    conversation(home, SESSION_A, [{ id: "gap", at: localAt(10, 30) }]);
    const files = collect(home);
    expect(credited(files)).toEqual([undefined]);
    expect(reportedCalls(files)).toEqual({ [FILE_EMAIL]: 1 });
  });

  test("parallel processes: the log that names the conversation wins, else the latest sign-in before the call", () => {
    const home = t3Home({
      [logName(localAt(9, 0), "acp-server", 1)]: signInLine(localAt(9, 0), ALPHA) +
        glog(localAt(10, 20), `Advertising 64 slash commands for session ${SESSION_A}`) + glog(localAt(12, 0), "last"),
      [logName(localAt(10, 30), "acp-server", 2)]: signInLine(localAt(10, 30), BETA) +
        glog(localAt(10, 50), `Tool confirmation for conversation ${SESSION_B} step 3`) + glog(localAt(11, 0), "last"),
    });
    conversation(home, SESSION_A, [{ id: "a", at: localAt(10, 45) }]); // named by ALPHA's log
    conversation(home, SESSION_B, [{ id: "b", at: localAt(10, 45) }]); // named by BETA's log
    conversation(home, SESSION_C, [{ id: "c", at: localAt(10, 45) }]); // named by neither: the latest sign-in wins
    conversation(home, SESSION_D, [{ id: "d", at: localAt(10, 15) }]); // only ALPHA's process was running
    const byFile = Object.fromEntries(collect(home).map((file) => [file.path.split("/").pop(), credited([file])[0]]));
    expect(byFile[`${SESSION_A}.db`]).toBe(ALPHA);
    expect(byFile[`${SESSION_B}.db`]).toBe(BETA);
    expect(byFile[`${SESSION_C}.db`]).toBe(BETA);
    expect(byFile[`${SESSION_D}.db`]).toBe(ALPHA);
  });

  test("a personal run with no sign-in file is credited from its own log, not Unknown Google account", () => {
    const home = directHome({
      [logName(localAt(6, 56, 40), "cli")]: signInLine(localAt(6, 56, 40), BETA) + glog(localAt(7, 30), "last"),
    });
    conversation(home, SESSION_A, [{ id: "direct-1", at: localAt(7, 0) }]);
    const files = collect(home);
    expect(files).toHaveLength(1);
    expect(files[0]!.account).toBe(UNKNOWN_GEMINI_ACCOUNT); // the file-level label has no sign-in to name
    expect(credited(files)).toEqual([BETA]);
    expect(reportedCalls(files)).toEqual({ [BETA]: 1 });
  });

  test("with no logs at all, the sign-in file's account stands, and with neither, Unknown Google account", () => {
    const withFile = t3Home({});
    conversation(withFile, SESSION_A, [{ id: "x", at: localAt(9, 0) }]);
    expect(collect(withFile)[0]!.account).toBe(FILE_EMAIL);
    expect(credited(collect(withFile))).toEqual([undefined]);

    const bare = t3Home({}, null);
    conversation(bare, SESSION_B, [{ id: "y", at: localAt(9, 0) }]);
    expect(collect(bare)[0]!.account).toBe(UNKNOWN_GEMINI_ACCOUNT);
    expect(credited(collect(bare))).toEqual([undefined]);
  });

  test("malformed log times neither sign in nor extend a window, so the calls they would cover stay unplaced", () => {
    const home = t3Home({
      [logName(localAt(9, 0))]:
        "I1399 08:00:00.000000      43 server_oauth.go:226] OAuth: authenticated successfully as " + BETA + "\n" +
        signInLine(localAt(9, 0), ALPHA) +
        glog(localAt(10, 0), "last") +
        "I1208 25:61:00.000000      43 server.go:1] a line with no real time\n",
    });
    conversation(home, SESSION_A, [
      { id: "early", at: localAt(8, 30) },
      { id: "inside", at: localAt(9, 30) },
      { id: "late", at: localAt(10, 30) },
    ]);
    expect(credited(collect(home))).toEqual([undefined, ALPHA, undefined]);
  });
});
