// A swapped Antigravity profile, end to end: the scan holds it back, the card says whom it is signed in as, the dashboard
// names the exact sign-in command, and `capacity-current` names the swap on stderr while its stdout stays quota rows.
// The notice itself is published by the collector through `antigravity-status` (see antigravity-status.test.ts).
import { beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { currentGeminiCapacity, geminiCapacityResult, type GeminiReadFailure } from "../src/gemini-capacity";
import { geminiLimits } from "../src/gemini-capacity-card";
import { geminiQuotaFromAntigravityUsage } from "../src/gemini-quota";
import { normalizeAuthenticationRequirements } from "../src/capacity-dashboard";
import { normalizeCodexLimits, renderLimitsHtml } from "../src/limits";
import { antigravityProfileHome } from "../src/antigravity-profiles";
import { authenticationRecord, profileSwapMessage, type ProfileSwap } from "../src/antigravity-profile-pins";
import { tempDir } from "./tmp";
import { signInJson } from "./antigravity-login-fake";

const ROOT = join(import.meta.dir, "..");
const GMAIL = "edihasaj@gmail.com";
const JOIN = "edi@joinfella.com";
const NOW = Date.parse("2026-11-28T01:00:00Z");
const OLD = Date.parse("2026-11-01T00:00:00Z");

/** The buckets a Google AI subscription answers `agy usage --json` with, in the shape the collector reads. */
const USAGE = {
  status: "SUCCESS",
  command: {
    name: "usage",
    data: { groups: [
      { name: "Gemini Models", buckets: [
        { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.94, reset_time: "2026-12-04T04:00:00Z" },
        { id: "gemini-5h", window: "5h", remaining_fraction: 0.8, reset_time: "2026-11-28T05:35:54Z" },
      ] },
      { name: "Claude and GPT models", buckets: [
        { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
        { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
      ] },
    ] },
  },
};

function fakeUsageCommand(): string {
  const folder = tempDir("antigravity-swap-agy-");
  const command = join(folder, "agy");
  writeFileSync(command, `#!/bin/sh\nprintf '%s' '${JSON.stringify(USAGE)}'\n`);
  chmodSync(command, 0o755);
  return command;
}

function signedIn(base: string, profile: "primary" | "secondary", email: string): void {
  const home = antigravityProfileHome(profile, base);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "antigravity-oauth-token"), signInJson(email), { mode: 0o600 });
}

function pins(path: string, profiles: Record<string, string>): string {
  writeFileSync(path, JSON.stringify({ version: 1, profiles }));
  return path;
}

const tierOffline = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;

beforeAll(() => {
  process.env.SPENDWATCH_CAPACITY_CACHE = join(tempDir("antigravity-swap-cache-"), "capacity-poll.db");
});

describe("swapped Antigravity profile: the scan", () => {
  test("holds the swapped profile back, reads the other profile, and reports the swap", async () => {
    const base = tempDir("antigravity-swap-base-");
    signedIn(base, "primary", GMAIL);
    signedIn(base, "secondary", GMAIL);
    const pinsPath = pins(join(tempDir("antigravity-swap-pins-"), "pins.json"), { primary: GMAIL, secondary: JOIN });
    const failures: GeminiReadFailure[] = [];
    const swaps: ProfileSwap[] = [];
    const cards = await currentGeminiCapacity(NOW, (failure) => failures.push(failure), {
      homes: [antigravityProfileHome("primary", base), antigravityProfileHome("secondary", base)],
      pinsPath,
      antigravityCommand: fakeUsageCommand(),
      fetch: tierOffline,
      coordinator: "",
      onProfileSwap: (swap) => swaps.push(swap),
    });

    expect(cards.map((card) => card.account)).toEqual([GMAIL]);
    expect(cards[0]!.usage.profile).toBe("primary");
    expect(swaps).toEqual([{ profile: "secondary", observed: GMAIL, expected: JOIN, owner: "primary" }]);
    expect(failures).toEqual([{
      email: JOIN,
      reason: "account-changed",
      message: profileSwapMessage(swaps[0]!),
    }]);
  });

  test("a first run with two different accounts is not a swap, and both cards are read", async () => {
    const base = tempDir("antigravity-swap-base-");
    signedIn(base, "primary", GMAIL);
    signedIn(base, "secondary", JOIN);
    const pinsPath = join(tempDir("antigravity-swap-pins-"), "pins.json");
    const failures: GeminiReadFailure[] = [];
    const swaps: ProfileSwap[] = [];
    const cards = await currentGeminiCapacity(NOW, (failure) => failures.push(failure), {
      homes: [antigravityProfileHome("primary", base), antigravityProfileHome("secondary", base)],
      pinsPath,
      antigravityCommand: fakeUsageCommand(),
      fetch: tierOffline,
      coordinator: "",
      onProfileSwap: (swap) => swaps.push(swap),
    });

    expect(swaps).toEqual([]);
    expect(failures).toEqual([]);
    // Cards are listed by account address, not by profile.
    expect(cards.map((card) => [card.account, card.usage.profile])).toEqual([[JOIN, "secondary"], [GMAIL, "primary"]]);
    expect(JSON.parse(readFileSync(pinsPath, "utf8")).profiles).toEqual({ primary: GMAIL, secondary: JOIN });
  });
});

describe("swapped Antigravity profile: the card and the dashboard", () => {
  test("a stale card for the expected account says who it is signed in as, instead of Not current", () => {
    const quota = geminiQuotaFromAntigravityUsage(USAGE, OLD)!;
    const card = geminiLimits({ gemini: quota, updatedAt: new Date(OLD).toISOString(), signedInAs: GMAIL }, NOW);
    expect(card).toContain("T3 is running as edihasaj@gmail.com — sign in again");
    expect(card).not.toContain("Not current");
    expect(geminiLimits({ gemini: quota, updatedAt: new Date(OLD).toISOString() }, NOW)).toContain("Not current");
  });

  test("the dashboard banner names the exact sign-in command and the account it is signed in as", () => {
    const authentication = normalizeAuthenticationRequirements([authenticationRecord({ profile: "secondary", observed: GMAIL, expected: JOIN }, "studio")]);
    const html = renderLimitsHtml([], { generatedAt: NOW, nowMs: NOW, authentication });

    expect(html).toContain('data-auth-provider="gemini" data-auth-profile="secondary"');
    expect(html).toContain("<code>spendwatch antigravity-login --profile secondary</code>");
    expect(html).toContain("Antigravity Secondary · edi@joinfella.com on studio — T3 is running as edihasaj@gmail.com — sign in again");
    expect(html).not.toContain("Sign in with Google");
  });

  test("the expected account's card shows the swap, with the banner beside it", () => {
    const snapshot = geminiCapacityResult(geminiQuotaFromAntigravityUsage(USAGE, OLD)!, { email: JOIN, tier: "Google AI Ultra" }, OLD)!;
    snapshot.usage.profile = "secondary";
    const accounts = normalizeCodexLimits([snapshot]);
    const authentication = normalizeAuthenticationRequirements([authenticationRecord({ profile: "secondary", observed: GMAIL, expected: JOIN }, "studio")]);
    const html = renderLimitsHtml(accounts, { generatedAt: NOW, nowMs: NOW, authentication });

    expect(html).toContain("T3 is running as edihasaj@gmail.com — sign in again");
    expect(html).not.toContain("Not current</strong>");
    expect(html).toContain("spendwatch antigravity-login --profile secondary");
  });

  test("the record keeps the observed account and drops a malformed one", () => {
    const [kept] = normalizeAuthenticationRequirements([{ kind: "authentication-required", provider: "gemini", device: "studio", account: JOIN, profile: "secondary", signedInAs: GMAIL }]);
    expect(kept).toEqual({ provider: "gemini", device: "studio", account: JOIN, profile: "secondary", signedInAs: GMAIL });
    const [unsigned] = normalizeAuthenticationRequirements([{ kind: "authentication-required", provider: "gemini", device: "studio", signedInAs: "not an address" }]);
    expect(unsigned!.signedInAs).toBeUndefined();
  });
});

describe("swapped Antigravity profile: capacity-current", () => {
  function capacityCurrent(home: string, pinPath: string): { stdout: string; stderr: string; exitCode: number | null } {
    // This machine has a real agy on the default lookup path, so these runs never read a sign-in: a profile whose sign-in
    // would be read is not created here, and the swap case never reaches the read at all.
    const out = Bun.spawnSync([process.execPath, join(ROOT, "src", "cli.ts"), "capacity-current", "--provider", "gemini", "--label", "studio"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        HOME: home,
        SPENDWATCH_ANTIGRAVITY_PINS: pinPath,
        SPENDWATCH_QUOTA_SNAPSHOT_DIR: tempDir("antigravity-swap-snapshots-"),
        SPENDWATCH_CAPACITY_CACHE: join(tempDir("antigravity-swap-cli-cache-"), "capacity-poll.db"),
      },
    });
    return { stdout: out.stdout.toString(), stderr: out.stderr.toString(), exitCode: out.exitCode };
  }

  test("keeps stdout to quota rows: a swap is named on stderr and never appended as a record", () => {
    const home = tempDir("antigravity-swap-home-");
    signedIn(home, "secondary", GMAIL);
    const pinPath = pins(join(tempDir("antigravity-swap-cli-pins-"), "pins.json"), { primary: GMAIL, secondary: JOIN });
    const result = capacityCurrent(home, pinPath);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
    expect(result.stderr).toContain("gemini capacity account-changed for edi@joinfella.com: Antigravity Secondary: T3 is running as edihasaj@gmail.com, expected edi@joinfella.com; that account is pinned to Antigravity Primary — sign in again");
  });

  test("prints no record when no profile is signed in as a different account", () => {
    const home = tempDir("antigravity-swap-home-");
    const pinPath = pins(join(tempDir("antigravity-swap-cli-pins-"), "pins.json"), { primary: GMAIL, secondary: JOIN });
    const result = capacityCurrent(home, pinPath);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
    expect(result.stderr).toBe("");
  });

  test("the record is what authenticationRecord builds, so the two cannot drift", () => {
    expect(authenticationRecord({ profile: "secondary", observed: GMAIL, expected: JOIN }, "local")).toMatchObject({
      kind: "authentication-required",
      provider: "gemini",
      account: JOIN,
      signedInAs: GMAIL,
    });
  });
});
