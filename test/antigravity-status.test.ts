// `spendwatch antigravity-status`: the notices collectors publish for T3 Antigravity profiles. A profile is reported
// when it is signed in as another account, or pinned with no readable sign-in. Nothing here may reach the network.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { antigravityStatus, AntigravityStatusError } from "../src/antigravity-status";
import { runAntigravityStatusCommand } from "../src/antigravity-status-cli";
import { antigravityProfileHome } from "../src/antigravity-profiles";
import { normalizeAuthenticationRequirements } from "../src/capacity-dashboard";
import { tempDir } from "./tmp";
import { signInJson } from "./antigravity-login-fake";

const ROOT = join(import.meta.dir, "..");
const GMAIL = "edihasaj@gmail.com";
const JOIN = "edi@joinfella.com";

/** A fresh base directory, a pin file with the given pins, and the sign-ins written as `signIns` says. */
function fixture(
  pinned: Record<string, string> | "unreadable",
  signIns: Partial<Record<"primary" | "secondary", string | "garbage">>,
): { base: string; pinsPath: string } {
  const base = tempDir("antigravity-status-base-");
  const pinsPath = join(tempDir("antigravity-status-pins-"), "antigravity-profiles.json");
  if (pinned === "unreadable") writeFileSync(pinsPath, "{broken");
  else writeFileSync(pinsPath, JSON.stringify({ version: 1, profiles: pinned }));
  for (const [profile, email] of Object.entries(signIns) as [("primary" | "secondary"), string | "garbage"][]) {
    const home = antigravityProfileHome(profile, base);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "antigravity-oauth-token"), email === "garbage" ? "{not json" : signInJson(email), { mode: 0o600 });
  }
  return { base, pinsPath };
}

describe("antigravity-status: what is reported", () => {
  test("nothing is reported when every profile is signed in as its pin", () => {
    const { base, pinsPath } = fixture({ primary: GMAIL, secondary: JOIN }, { primary: GMAIL, secondary: JOIN });
    expect(antigravityStatus({ base, pinsPath })).toEqual({ records: [], lines: [], problems: [] });
  });

  test("a profile signed in as another profile's pinned account is a swap, with the pin as the account", () => {
    const { base, pinsPath } = fixture({ primary: GMAIL, secondary: JOIN }, { primary: GMAIL, secondary: GMAIL });
    const status = antigravityStatus({ base, pinsPath });
    expect(status.records).toEqual([{
      kind: "authentication-required", provider: "gemini", account: JOIN, profile: "secondary", signedInAs: GMAIL,
    }]);
    expect(status.records[0]).not.toHaveProperty("device");
    expect(status.lines).toEqual([
      "Antigravity Secondary: T3 is running as edihasaj@gmail.com, expected edi@joinfella.com; that account is pinned to Antigravity Primary — sign in again",
    ]);
  });

  test("a profile signed in as an account no profile is pinned to is a swap against its own pin", () => {
    const { base, pinsPath } = fixture({ primary: GMAIL, secondary: JOIN }, { primary: GMAIL, secondary: "someone@else.example" });
    expect(antigravityStatus({ base, pinsPath }).records).toEqual([{
      kind: "authentication-required", provider: "gemini", account: JOIN, profile: "secondary", signedInAs: "someone@else.example",
    }]);
  });

  test("an unpinned profile signed in as another profile's account is reported without an account", () => {
    const { base, pinsPath } = fixture({ primary: GMAIL }, { primary: GMAIL, secondary: GMAIL });
    const status = antigravityStatus({ base, pinsPath });
    expect(status.records).toEqual([{
      kind: "authentication-required", provider: "gemini", profile: "secondary", signedInAs: GMAIL,
    }]);
  });

  test("a pinned profile with no sign-in file is signed out: the pin is the account and nothing is signed in as", () => {
    const { base, pinsPath } = fixture({ primary: GMAIL, secondary: JOIN }, { primary: GMAIL });
    const status = antigravityStatus({ base, pinsPath });
    expect(status.records).toEqual([{ kind: "authentication-required", provider: "gemini", account: JOIN, profile: "secondary" }]);
    expect(status.records[0]).not.toHaveProperty("signedInAs");
    expect(status.lines).toEqual(["Antigravity Secondary is pinned to edi@joinfella.com but has no readable sign-in"]);
  });

  test("a pinned profile whose sign-in cannot be parsed is signed out, not swapped", () => {
    const { base, pinsPath } = fixture({ primary: GMAIL, secondary: JOIN }, { primary: GMAIL, secondary: "garbage" });
    expect(antigravityStatus({ base, pinsPath }).records).toEqual([
      { kind: "authentication-required", provider: "gemini", account: JOIN, profile: "secondary" },
    ]);
  });

  test("a profile with no pin and no sign-in is not reported: there is nothing to sign in again", () => {
    const { base, pinsPath } = fixture({ primary: GMAIL }, { primary: GMAIL });
    expect(antigravityStatus({ base, pinsPath }).records).toEqual([]);
  });

  test("reports both profiles in profile order when both have a problem", () => {
    const { base, pinsPath } = fixture({ primary: GMAIL, secondary: JOIN }, { primary: JOIN, secondary: GMAIL });
    expect(antigravityStatus({ base, pinsPath }).records.map((record) => record.profile)).toEqual(["primary", "secondary"]);
  });
});

describe("antigravity-status: pins and the network", () => {
  test("a first sighting pins an unpinned profile, exactly as the quota read does, and reports nothing for it", () => {
    const { base, pinsPath } = fixture({}, { primary: GMAIL, secondary: JOIN });
    expect(antigravityStatus({ base, pinsPath }).records).toEqual([]);
    expect(JSON.parse(readFileSync(pinsPath, "utf8")).profiles).toEqual({ primary: GMAIL, secondary: JOIN });
  });

  test("a profile with no sign-in is never pinned", () => {
    const { base, pinsPath } = fixture({}, { primary: GMAIL });
    antigravityStatus({ base, pinsPath });
    expect(JSON.parse(readFileSync(pinsPath, "utf8")).profiles).toEqual({ primary: GMAIL });
  });

  test("an unreadable pin file is an internal failure, and nothing is judged or written", () => {
    const { base, pinsPath } = fixture("unreadable", { primary: GMAIL });
    expect(() => antigravityStatus({ base, pinsPath })).toThrow(AntigravityStatusError);
    expect(readFileSync(pinsPath, "utf8")).toBe("{broken");
  });

  test("never calls fetch", () => {
    const { base, pinsPath } = fixture({ primary: GMAIL, secondary: JOIN }, { primary: GMAIL, secondary: GMAIL });
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls += 1; return new Response("{}"); }) as unknown as typeof fetch;
    try {
      antigravityStatus({ base, pinsPath });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(calls).toBe(0);
  });
});

describe("antigravity-status: the command", () => {
  function run(argv: string[], base: string, pinsPath: string) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = runAntigravityStatusCommand(argv, { stdout: (t) => stdout.push(t), stderr: (t) => stderr.push(t), base, pinsPath });
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  }

  test("--json prints a JSON array of records with no device field, and exits 0", () => {
    const { base, pinsPath } = fixture({ primary: GMAIL, secondary: JOIN }, { primary: GMAIL, secondary: GMAIL });
    const result = run(["antigravity-status", "--json"], base, pinsPath);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual([{
      kind: "authentication-required", provider: "gemini", account: JOIN, profile: "secondary", signedInAs: GMAIL,
    }]);
  });

  test("--json prints an empty array when every profile is fine, and exits 0", () => {
    const { base, pinsPath } = fixture({ primary: GMAIL, secondary: JOIN }, { primary: GMAIL, secondary: JOIN });
    const result = run(["antigravity-status", "--json"], base, pinsPath);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
  });

  test("the text form names each problem and says so when there is none", () => {
    const fine = fixture({ primary: GMAIL }, { primary: GMAIL });
    expect(run(["antigravity-status"], fine.base, fine.pinsPath).stdout).toBe("Every Antigravity profile is signed in as its pinned account.\n");
    const signedOut = fixture({ secondary: JOIN }, {});
    expect(run(["antigravity-status"], signedOut.base, signedOut.pinsPath).stdout)
      .toBe("Antigravity Secondary is pinned to edi@joinfella.com but has no readable sign-in\n");
  });

  test("an unreadable pin file exits 1 with a fixed sentence on stderr and no stdout", () => {
    const { base, pinsPath } = fixture("unreadable", {});
    const result = run(["antigravity-status", "--json"], base, pinsPath);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("Antigravity profile pins could not be read; fix or remove the pin file.\n");
  });

  test("an unknown option exits 2 with the help, and other argv is not this command", () => {
    const { base, pinsPath } = fixture({}, {});
    const result = run(["antigravity-status", "--device", "studio"], base, pinsPath);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('unknown option "--device"');
    expect(runAntigravityStatusCommand(["report"], {})).toBeUndefined();
  });

  test("the built CLI dispatches the command, writes only JSON to stdout and never creates a pin for a signed-out profile", () => {
    const home = tempDir("antigravity-status-home-");
    const pinsPath = join(tempDir("antigravity-status-cli-pins-"), "pins.json");
    writeFileSync(pinsPath, JSON.stringify({ version: 1, profiles: { primary: GMAIL, secondary: JOIN } }));
    const out = Bun.spawnSync([process.execPath, join(ROOT, "src", "cli.ts"), "antigravity-status", "--json"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: home, SPENDWATCH_ANTIGRAVITY_PINS: pinsPath },
    });
    // Both profiles are pinned and this home has no sign-in, so both are signed out: the command reports them.
    expect(out.exitCode).toBe(0);
    expect(JSON.parse(out.stdout.toString())).toEqual([
      { kind: "authentication-required", provider: "gemini", account: GMAIL, profile: "primary" },
      { kind: "authentication-required", provider: "gemini", account: JOIN, profile: "secondary" },
    ]);
    expect(out.stderr.toString()).toBe("");
    expect(existsSync(join(home, ".local", "state"))).toBe(false);
    expect(JSON.parse(readFileSync(pinsPath, "utf8")).profiles).toEqual({ primary: GMAIL, secondary: JOIN });
  });
});

describe("antigravity-status: the record in the hosted dashboard", () => {
  test("the dashboard keeps signedInAs once a collector has stamped the device", () => {
    const record = { kind: "authentication-required", provider: "gemini", account: JOIN, profile: "secondary", signedInAs: GMAIL };
    const stamped = JSON.parse(JSON.stringify({ ...record, device: "studio", devices: ["studio"] }));
    expect(normalizeAuthenticationRequirements([stamped])).toEqual([{
      provider: "gemini", device: "studio", account: JOIN, profile: "secondary", signedInAs: GMAIL,
    }]);
  });

  test("an unstamped record is not shown: the dashboard needs a device", () => {
    expect(normalizeAuthenticationRequirements([{
      kind: "authentication-required", provider: "gemini", account: JOIN, profile: "secondary", signedInAs: GMAIL,
    }])).toEqual([]);
  });
});

describe("antigravity-status: exit codes", () => {
  test("a pin that cannot be written is named on stderr, and the command still exits 0", () => {
    const { base, pinsPath } = fixture({}, { secondary: JOIN });
    // Make the pin file a symbolic link: its writer refuses that, so the first sighting cannot be pinned.
    const target = join(tempDir("antigravity-status-pin-target-"), "pins.json");
    writeFileSync(target, JSON.stringify({ version: 1, profiles: {} }));
    unlinkSync(pinsPath);
    symlinkSync(target, pinsPath);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = runAntigravityStatusCommand(["antigravity-status"], {
      stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text), base, pinsPath,
    });
    expect(code).toBe(0);
    expect(stderr.join("")).toBe("Antigravity Secondary sign-in could not be pinned\n");
    expect(stdout.join("")).toBe("Every Antigravity profile is signed in as its pinned account.\n");
    expect(JSON.parse(readFileSync(target, "utf8")).profiles).toEqual({});
  });

  test("a runtime swap is listed with its observed account, from the newest recent log", () => {
    const { base, pinsPath } = fixture({ primary: GMAIL, secondary: JOIN }, { primary: GMAIL, secondary: JOIN });
    const log = join(antigravityProfileHome("secondary", base), "log");
    mkdirSync(log, { recursive: true });
    writeFileSync(join(log, "acp-server-1.log"), `server_oauth.go:226] OAuth: authenticated successfully as ${GMAIL}\n`);
    const result = antigravityStatus({ base, pinsPath });
    expect(result.records).toEqual([{
      kind: "authentication-required", provider: "gemini", account: JOIN, profile: "secondary", signedInAs: GMAIL,
    }]);
    expect(result.lines).toEqual([
      "Antigravity Secondary: T3 is running as edihasaj@gmail.com, expected edi@joinfella.com; that account is pinned to Antigravity Primary — sign in again",
    ]);
  });
});
