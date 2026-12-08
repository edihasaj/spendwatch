// The account T3's running Antigravity sessions authenticate as, read from the newest recent `acp-server` log. Synthetic
// logs only. These tests pin the rules: only the newest recent log counts, an old or missing log is no signal, links are
// refused, the read is bounded to the tail, and a line that names no valid address is ignored.
import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_LOG_WINDOW_MS, runtimeSignInAccount } from "../src/antigravity-runtime-account";
import { antigravityProfileHome } from "../src/antigravity-profiles";
import { reviewProfileSignIns } from "../src/antigravity-profile-pins";
import { tempDir } from "./tmp";
import { signInJson } from "./antigravity-login-fake";

const GMAIL = "edihasaj@gmail.com";
const JOIN = "edi@joinfella.com";
const NOW = Date.parse("2026-12-08T12:00:00Z");
const LINE = (email: string) => `2026-12-08T11:59:00Z server_oauth.go:226] OAuth: authenticated successfully as ${email}\n`;

/** A profile home with a `log` directory; `logs` maps a file name to its text and the age of its last write. */
function home(logs: Record<string, { text: string; ageMs: number }>): string {
  const profileHome = antigravityProfileHome("secondary", tempDir("antigravity-runtime-base-"));
  const directory = join(profileHome, "log");
  mkdirSync(directory, { recursive: true });
  for (const [name, { text, ageMs }] of Object.entries(logs)) {
    const path = join(directory, name);
    writeFileSync(path, text);
    const at = new Date(NOW - ageMs);
    utimesSync(path, at, at);
  }
  return profileHome;
}

describe("the running account, from the newest recent log", () => {
  test("no log directory, or no log in it, is no runtime signal", () => {
    const empty = join(tempDir("antigravity-runtime-empty-"), "antigravity-acp");
    expect(runtimeSignInAccount(empty, NOW)).toBeUndefined();
    expect(runtimeSignInAccount(home({}), NOW)).toBeUndefined();
  });

  test("a recent log that names an account gives that account", () => {
    expect(runtimeSignInAccount(home({ "acp-server-1.log": { text: LINE(GMAIL), ageMs: 60_000 } }), NOW)).toBe(GMAIL);
  });

  test("the last sign-in line in the log is the one that counts", () => {
    const text = LINE(JOIN) + "something else\n" + LINE(GMAIL);
    expect(runtimeSignInAccount(home({ "acp-server-1.log": { text, ageMs: 1_000 } }), NOW)).toBe(GMAIL);
  });

  test("a log older than the six-hour window is ignored, and so is a log with no sign-in line", () => {
    expect(RUNTIME_LOG_WINDOW_MS).toBe(6 * 60 * 60_000);
    expect(runtimeSignInAccount(home({ "acp-server-1.log": { text: LINE(GMAIL), ageMs: RUNTIME_LOG_WINDOW_MS + 1 } }), NOW)).toBeUndefined();
    expect(runtimeSignInAccount(home({ "acp-server-1.log": { text: "no sign-in here\n", ageMs: 1_000 } }), NOW)).toBeUndefined();
  });

  test("only the newest log decides: an older recent log does not stand in for a newer one that names nothing", () => {
    const logs = {
      "acp-server-old.log": { text: LINE(JOIN), ageMs: 2 * 60 * 60_000 },
      "acp-server-new.log": { text: "started\n", ageMs: 60_000 },
    };
    expect(runtimeSignInAccount(home(logs), NOW)).toBeUndefined();
    expect(runtimeSignInAccount(home({ ...logs, "acp-server-new.log": { text: LINE(GMAIL), ageMs: 60_000 } }), NOW)).toBe(GMAIL);
  });

  test("the newest recent log wins over an older one even when the older one is also recent", () => {
    const logs = {
      "acp-server-a.log": { text: LINE(JOIN), ageMs: 3 * 60 * 60_000 },
      "acp-server-b.log": { text: LINE(GMAIL), ageMs: 10 * 60_000 },
    };
    expect(runtimeSignInAccount(home(logs), NOW)).toBe(GMAIL);
  });

  test("a file that is not an acp-server log is never read", () => {
    expect(runtimeSignInAccount(home({ "other.log": { text: LINE(GMAIL), ageMs: 1_000 } }), NOW)).toBeUndefined();
  });

  test("reads only the tail of a large log: a sign-in line far from the end is not seen", () => {
    const filler = "x".repeat(1024) + "\n";
    const text = LINE(GMAIL) + filler.repeat(400);
    expect(runtimeSignInAccount(home({ "acp-server-1.log": { text, ageMs: 1_000 } }), NOW)).toBeUndefined();
    expect(runtimeSignInAccount(home({ "acp-server-2.log": { text: filler.repeat(400) + LINE(GMAIL), ageMs: 1_000 } }), NOW)).toBe(GMAIL);
  });

  test("a line whose value is not a valid address is ignored", () => {
    expect(runtimeSignInAccount(home({ "acp-server-1.log": { text: LINE("not an address"), ageMs: 1_000 } }), NOW)).toBeUndefined();
  });

  test("a symbolic link as the log directory or as the log is refused", () => {
    const real = home({ "acp-server-1.log": { text: LINE(GMAIL), ageMs: 1_000 } });
    const linkedDirectory = join(tempDir("antigravity-runtime-link-"), "antigravity-acp");
    mkdirSync(linkedDirectory);
    symlinkSync(join(real, "log"), join(linkedDirectory, "log"));
    expect(runtimeSignInAccount(linkedDirectory, NOW)).toBeUndefined();

    const target = join(tempDir("antigravity-runtime-target-"), "acp-server-9.log");
    writeFileSync(target, LINE(JOIN));
    const linkedLog = home({});
    symlinkSync(target, join(linkedLog, "log", "acp-server-9.log"));
    expect(runtimeSignInAccount(linkedLog, NOW)).toBeUndefined();
  });
});

describe("a runtime account in the profile judgement", () => {
  test("a profile whose file matches its pin, but whose sessions run as another account, is a runtime swap and is still read", () => {
    const base = tempDir("antigravity-runtime-review-");
    const pinsPath = join(tempDir("antigravity-runtime-pins-"), "pins.json");
    writeFileSync(pinsPath, JSON.stringify({ version: 1, profiles: { primary: GMAIL, secondary: JOIN } }));
    const primary = antigravityProfileHome("primary", base);
    const secondary = antigravityProfileHome("secondary", base);
    for (const [directory, email] of [[primary, GMAIL], [secondary, JOIN]] as const) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "antigravity-oauth-token"), signInJson(email), { mode: 0o600 });
    }
    mkdirSync(join(secondary, "log"));
    writeFileSync(join(secondary, "log", "acp-server-1.log"), LINE(GMAIL));
    utimesSync(join(secondary, "log", "acp-server-1.log"), new Date(NOW - 60_000), new Date(NOW - 60_000));

    const review = reviewProfileSignIns([primary, secondary], pinsPath, { nowMs: NOW });
    expect(review.swaps).toEqual([{ profile: "secondary", observed: GMAIL, expected: JOIN, owner: "primary", via: "runtime" }]);
    expect(review.homes).toEqual([primary, secondary]);
    expect(review.problems).toEqual([]);
  });

  test("a runtime account that matches the pin, or names no pinned profile's account when there is no pin, is not a swap", () => {
    const base = tempDir("antigravity-runtime-clean-");
    const pinsPath = join(tempDir("antigravity-runtime-clean-pins-"), "pins.json");
    writeFileSync(pinsPath, JSON.stringify({ version: 1, profiles: { secondary: JOIN } }));
    const secondary = antigravityProfileHome("secondary", base);
    mkdirSync(secondary, { recursive: true });
    writeFileSync(join(secondary, "antigravity-oauth-token"), signInJson(JOIN), { mode: 0o600 });
    mkdirSync(join(secondary, "log"));
    writeFileSync(join(secondary, "log", "acp-server-1.log"), LINE(JOIN));
    expect(reviewProfileSignIns([secondary], pinsPath, { nowMs: NOW }).swaps).toEqual([]);
  });

  test("a file that is itself swapped is judged from the file, and the runtime is not consulted for it", () => {
    const base = tempDir("antigravity-runtime-file-");
    const pinsPath = join(tempDir("antigravity-runtime-file-pins-"), "pins.json");
    writeFileSync(pinsPath, JSON.stringify({ version: 1, profiles: { secondary: JOIN } }));
    const secondary = antigravityProfileHome("secondary", base);
    mkdirSync(secondary, { recursive: true });
    writeFileSync(join(secondary, "antigravity-oauth-token"), signInJson(GMAIL), { mode: 0o600 });
    const review = reviewProfileSignIns([secondary], pinsPath, { nowMs: NOW, runtimeAccount: () => "someone@else.example" });
    expect(review.swaps).toEqual([{ profile: "secondary", observed: GMAIL, expected: JOIN }]);
    expect(review.homes).toEqual([]);
  });

  test("with no runtime signal at all, the review is exactly what it was before", () => {
    const base = tempDir("antigravity-runtime-none-");
    const pinsPath = join(tempDir("antigravity-runtime-none-pins-"), "pins.json");
    writeFileSync(pinsPath, JSON.stringify({ version: 1, profiles: { secondary: JOIN } }));
    const secondary = antigravityProfileHome("secondary", base);
    mkdirSync(secondary, { recursive: true });
    writeFileSync(join(secondary, "antigravity-oauth-token"), signInJson(JOIN), { mode: 0o600 });
    const review = reviewProfileSignIns([secondary], pinsPath, { nowMs: NOW });
    expect(review).toEqual({ homes: [secondary], swaps: [], problems: [] });
  });
});
