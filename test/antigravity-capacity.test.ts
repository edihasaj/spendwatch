// GateFox's Gemini provider signs in through Antigravity CLI (`agy`), so the Gemini card is read from that sign-in.
// A fake agy provides official quota buckets while exercising disposable-home isolation.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { provisionStubKeychain, releaseStubKeychain, stubKeychainDirectory } from "../src/antigravity-keychain";
import { join } from "node:path";
import { currentGeminiCapacity, type GeminiReadFailure } from "../src/gemini-capacity";
import { geminiCredentialHomes, scanGeminiHomes } from "../src/gemini-credential";
import { antigravityPlanLabel, antigravityWeeklyCapped, geminiQuotaFromAntigravityUsage, geminiQuotaFromRows, geminiWeekSummary, updateGeminiWeek } from "../src/gemini-quota";
import { carrySnapshot, pollKey, sanitizePollSnapshot } from "../src/capacity-poll";
import { normalizeCodexLimits, renderLimitsHtml } from "../src/limits";
import { geminiLimits } from "../src/gemini-capacity-card";
import { tempDir } from "./tmp";

const NOW = Date.parse("2026-11-28T01:00:00Z");
const STORED_ACCESS = "stored-antigravity-access";
const STORED_REFRESH = "stored-antigravity-refresh";
const REFRESHED_ACCESS = "refreshed-antigravity-access";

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

function signIn(access: string, expiry: string, email = "user@example.com"): string {
  return JSON.stringify({
    token: { access_token: access, token_type: "Bearer", refresh_token: STORED_REFRESH, expiry, expires_in: 3599 },
    auth_method: "consumer",
    ...(email ? { id_token_email: email } : {}),
  });
}

function antigravityHome(expiry = "2099-01-01T00:00:00Z", email = "user@example.com"): string {
  const home = tempDir("antigravity-home-");
  const directory = join(home, ".gemini", "antigravity-cli");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, "antigravity-oauth-token"), signIn(STORED_ACCESS, expiry, email), { mode: 0o600 });
  writeFileSync(join(directory, "installation_id"), "install-id\n");
  return home;
}

function fakeAgy(failure = false): { command: string; log: string } {
  const folder = tempDir("fake-agy-");
  const log = join(folder, "homes.log");
  const command = join(folder, "agy");
  const output = failure ? "printf 'Please sign in' >&2; exit 1" : `printf '%s' '${JSON.stringify(USAGE)}'`;
  writeFileSync(command, `#!/bin/sh
printf '%s %s %s\n' "$HOME" "$1" "$2" > '${log}'
`
    + `test "$AGY_ACP_FORCE_FILE_STORAGE" = 1 && test "$AGY_CLI_DISABLE_AUTO_UPDATE" = true || exit 2
`
    + `test -f "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" || exit 3
`
    + `printf '%s' '${signIn(REFRESHED_ACCESS, "2099-01-01T00:00:00Z")}' > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"
`
    + `${output}
`);
  chmodSync(command, 0o755);
  return { command, log };
}

async function read(home: string, command: string, failures: GeminiReadFailure[] = [], tier?: string) {
  process.env.SPENDWATCH_CAPACITY_CACHE = join(tempDir("antigravity-poll-"), "capacity-poll.db");
  return currentGeminiCapacity(NOW, (failure) => failures.push(failure), {
    homes: [home], antigravityCommand: command, coordinator: "",
    fetch: (async (url, init) => {
      expect(String(url)).toBe("https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${REFRESHED_ACCESS}`);
      expect(JSON.parse(String(init?.body)).metadata.ideType).toBe("ANTIGRAVITY");
      return tier
        ? Response.json({ paidTier: { name: tier }, currentTier: { name: "Antigravity" } })
        : new Response(null, { status: 503 });
    }) as typeof fetch,
  });
}

describe("Antigravity quota pools", () => {
  test("keeps both real windows per pool and removes epoch resets", () => {
    const quota = geminiQuotaFromAntigravityUsage(USAGE, NOW)!;
    expect(quota.rows.map((row) => [row.family, row.antigravityWindow, row.usedPercent, row.windowMinutes, row.resetsAt]))
      .toEqual([
        ["antigravity-gemini", "5h", 20, 300, "2026-11-28T05:35:54.000Z"],
        ["antigravity-gemini", "weekly", 6, 10080, "2026-12-04T04:00:00.000Z"],
        ["antigravity-partner", "5h", 0, 300, undefined],
        ["antigravity-partner", "weekly", 0, 10080, undefined],
      ]);
    expect(antigravityPlanLabel(quota)).toBe("Antigravity · Dual pool");
    expect(quota.primary).toEqual({ usedPercent: 20, windowMinutes: 300, resetsAt: "2026-11-28T05:35:54.000Z" });
    expect(geminiQuotaFromRows(quota.rows)?.rows).toEqual(quota.rows);
    expect(geminiQuotaFromAntigravityUsage([], NOW)).toBeUndefined();
  });

  test("keeps a weekly-only Starter reading and ignores unmeasured buckets", () => {
    const reading = structuredClone(USAGE);
    reading.command.data.groups = [{ name: "Gemini Models", buckets: [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.94, reset_time: "2026-12-04T04:00:00Z" },
      { id: "gemini-5h", window: "5h", remaining_fraction: -1, reset_time: "" },
      { id: "other-weekly", window: "weekly", remaining_fraction: 1, reset_time: "" },
    ] }];
    const quota = geminiQuotaFromAntigravityUsage(reading, NOW)!;
    expect(quota.rows).toHaveLength(1);
    expect(antigravityPlanLabel(quota)).toBe("Antigravity · Weekly only");
    expect(quota.primary?.windowMinutes).toBe(10080);
    expect(quota.primary?.usedPercent).toBe(6);
  });
});

describe("Antigravity card", () => {
  test("uses the shared pace marker only for current, started official windows", () => {
    const quota = geminiQuotaFromAntigravityUsage(USAGE, NOW)!;
    const row = quota.rows.find(row => row.antigravityWindow === "weekly" && row.family === "antigravity-gemini")!;
    const weekly = geminiQuotaFromRows([row])!;
    const current = geminiLimits({ gemini: weekly, updatedAt: new Date(NOW).toISOString() }, NOW);
    expect(current).toContain('class="pace-marker');
    expect(current).toContain("under pace");
    expect(current).toContain("Lasts until reset");
    const stale = geminiLimits({ gemini: weekly, updatedAt: new Date(NOW - 8 * 60_000).toISOString() }, NOW);
    expect(stale).not.toContain('class="pace-marker');
    expect(stale).toContain("Not current");
    const expired = geminiLimits({ gemini: weekly, updatedAt: row.resetsAt }, Date.parse(row.resetsAt!));
    expect(expired).not.toContain('class="pace-marker');
    expect(expired).toContain("Cycle ended");
    const legacy = geminiQuotaFromRows([{ ...row, antigravityWindow: undefined, models: ["gemini-4-hydrogen"] }])!;
    expect(geminiLimits({ gemini: legacy, updatedAt: new Date(NOW).toISOString() }, NOW)).not.toContain('class="pace-marker');
  });

  test("an untouched pool says its timer has not started, and the row repeats no percentage", () => {
    const untouched = geminiQuotaFromRows([
      { label: "x", family: "antigravity-gemini", models: ["gemini-3-flash"], usedPercent: 0, windowMinutes: 300, resetsAt: "2026-11-28T06:00:00Z" },
    ])!;
    const card = geminiLimits({ gemini: untouched, updatedAt: new Date(NOW).toISOString() }, NOW);
    expect(card).toContain("100% left");
    expect(card).toContain("Timer starts on first use");
    expect(card).not.toContain("data-reset=");
    // A cached two-row snapshot still renders rows, each without a repeated percentage or a lone heading.
    const two = geminiQuotaFromRows([
      { label: "x", family: "antigravity-gemini", models: ["gemini-3-flash"], usedPercent: 30, windowMinutes: 300, resetsAt: "2026-11-28T05:00:00Z" },
      { label: "x", family: "antigravity-partner", models: ["claude-opus-5-5-high"], usedPercent: 0, windowMinutes: 300, resetsAt: "2026-11-28T06:00:00Z" },
    ])!;
    const rows = geminiLimits({ gemini: two, updatedAt: new Date(NOW).toISOString() }, NOW);
    expect(rows).not.toContain("gemini-group-label");
    expect(rows).toContain("<strong>70% left</strong>");
    expect(rows).toContain("Timer starts on first use");
  });
});

describe("Antigravity weekly ledger", () => {
  const row = (family: "antigravity-gemini" | "antigravity-partner", usedPercent: number, resetsAt: string) =>
    ({ label: "x", family, models: ["m"], usedPercent, windowMinutes: 300, resetsAt });

  test("keeps each window's peak, skips untouched pools and drops windows older than a week", () => {
    const first = updateGeminiWeek([], [row("antigravity-gemini", 10, "2026-11-28T05:00:00Z"), row("antigravity-partner", 0, "2026-11-28T06:00:00Z")], NOW);
    expect(first).toEqual({ "antigravity-gemini": [{ resetsAt: "2026-11-28T05:00:00.000Z", usedPercent: 10 }] });
    // A later read of the same window (a few seconds of reset jitter) raises its peak instead of adding a window.
    const second = updateGeminiWeek([first], [row("antigravity-gemini", 35, "2026-11-28T05:00:20Z")], NOW + 3_600_000);
    expect(second?.["antigravity-gemini"]).toEqual([{ resetsAt: "2026-11-28T05:00:00.000Z", usedPercent: 35 }]);
    // The next window adds to the week; a week and six hours on, only the first one has dropped out.
    const third = updateGeminiWeek([second], [row("antigravity-gemini", 50, "2026-11-28T12:00:00Z")], NOW + 8 * 3_600_000);
    expect(geminiWeekSummary(third?.["antigravity-gemini"], NOW + 8 * 3_600_000)).toEqual({ windowsUsed: 0.9, windows: 2, capped: false });
    const later = updateGeminiWeek([third], [], NOW + 7 * 86_400_000 + 6 * 3_600_000);
    expect(later?.["antigravity-gemini"]?.map((cycle) => cycle.resetsAt)).toEqual(["2026-11-28T12:00:00.000Z"]);
  });

  test("a spent pool whose reset is past one window is the weekly limit, and the card says so", () => {
    const capped = row("antigravity-partner", 100, "2026-12-01T00:00:00Z");
    expect(antigravityWeeklyCapped(capped, NOW)).toBe(true);
    expect(antigravityWeeklyCapped(row("antigravity-partner", 100, "2026-11-28T05:30:00Z"), NOW)).toBe(false);
    const week = updateGeminiWeek([{ "antigravity-partner": [{ resetsAt: "2026-11-27T20:00:00Z", usedPercent: 100 }] }], [capped], NOW);
    expect(geminiWeekSummary(week?.["antigravity-partner"], NOW)).toEqual({ windowsUsed: 2, windows: 2, capped: true });
    const quota = geminiQuotaFromRows([row("antigravity-gemini", 10, "2026-11-28T05:00:00Z"), capped])!;
    quota.week = week;
    const card = geminiLimits({ gemini: quota, updatedAt: new Date(NOW).toISOString() }, NOW);
    expect(card).toContain('<strong class="word" title="The weekly limit is reached; the pool refills at the weekly reset">Weekly limit reached</strong>');
    expect(card).toContain("Claude &amp; GPT 2 windows · weekly limit hit");
  });

  test("the poll store carries the week across readings and drops a malformed ledger", () => {
    const reading = (usedPercent: number, at: number, week?: unknown) => ({
      provider: "gemini", account: "user@example.com",
      usage: { accountEmail: "user@example.com", primary: { usedPercent, windowMinutes: 300, resetsAt: "2026-11-28T05:00:00Z" },
        secondary: null, tertiary: null, updatedAt: new Date(at).toISOString(),
        buckets: [row("antigravity-gemini", usedPercent, "2026-11-28T05:00:00Z")], ...(week ? { week } : {}) },
      pace: null,
    });
    const key = pollKey("gemini", "user@example.com");
    const one = carrySnapshot(undefined, sanitizePollSnapshot(reading(10, NOW), key, NOW));
    const two = carrySnapshot(one, sanitizePollSnapshot(reading(0, NOW + 60_000), key, NOW + 60_000));
    expect((two.usage as { week?: unknown }).week).toEqual({ "antigravity-gemini": [{ resetsAt: "2026-11-28T05:00:00.000Z", usedPercent: 10 }] });
    const bad = sanitizePollSnapshot(reading(5, NOW, { "antigravity-gemini": [{ resetsAt: "nope", usedPercent: 500 }], other: [1] }), key, NOW);
    expect((bad.usage as { week?: unknown }).week).toBeUndefined();
  });
});

describe("Antigravity stub keychain", () => {
  test("is made, set as the home's default while writable, then made read-only, and can be released", () => {
    const home = tempDir("stub-keychain-");
    const calls: string[] = [];
    const ok = provisionStubKeychain(home, { platform: "darwin", security: (runHome, args) => {
      expect(runHome).toBe(home);
      calls.push(args[0]!);
      if (args[0] === "create-keychain") writeFileSync(args.at(-1)!, "stub", { mode: 0o600 });
    } });
    expect(ok).toBe(true);
    expect(calls).toEqual(["create-keychain", "list-keychains", "default-keychain"]);
    expect(statSync(stubKeychainDirectory(home)).mode & 0o777).toBe(0o500);
    expect(statSync(join(stubKeychainDirectory(home), "login.keychain-db")).mode & 0o777).toBe(0o400);
    releaseStubKeychain(home);
    rmSync(home, { recursive: true, force: true });
    expect(existsSync(home)).toBe(false);
  });

  test("off macOS or when security fails nothing throws and the folder stays removable", () => {
    const home = tempDir("stub-keychain-fail-");
    expect(provisionStubKeychain(home, { platform: "linux", security: () => { throw new Error("not on linux"); } })).toBe(false);
    expect(provisionStubKeychain(home, { platform: "darwin", security: () => { throw new Error("denied"); } })).toBe(false);
    expect(statSync(stubKeychainDirectory(home)).mode & 0o777).toBe(0o700);
  });
});

describe("Antigravity sign-in", () => {
  test("is read with its own account label, ahead of an older Gemini CLI login", () => {
    const home = antigravityHome();
    writeFileSync(join(home, ".gemini", "oauth_creds.json"), JSON.stringify({ access_token: "old", expiry_date: 1 }), { mode: 0o600 });
    writeFileSync(join(home, ".gemini", "google_accounts.json"), JSON.stringify({ active: "user@example.com" }));
    const { accounts, refusals } = scanGeminiHomes([home]);
    expect(refusals).toEqual([]);
    expect(accounts.map((account) => [account.email, account.signIn, account.credential.expiresAt]))
      .toEqual([["user@example.com", "antigravity", Date.parse("2099-01-01T00:00:00Z")]]);
  });

  test("an unnamed or readable-by-others sign-in is refused by class", () => {
    const unnamed = antigravityHome("2099-01-01T00:00:00Z", "");
    const open = antigravityHome();
    chmodSync(join(open, ".gemini", "antigravity-cli", "antigravity-oauth-token"), 0o644);
    expect(scanGeminiHomes([unnamed, open]).refusals.map((refusal) => refusal.reason)).toEqual(["unnamed-account", "not-private"]);
  });
});

describe("Antigravity collect", () => {
  test("the T3 secondary sign-in keeps its quota card label through refresh and polling", async () => {
    const base = tempDir("t3-gemini-home-");
    const id = createHash("sha256").update("antigravity-secondary").digest("hex");
    const home = join(base, ".t3", "userdata", "providers", "antigravity", id, "antigravity-acp");
    const email = "a-secondary@example.com";
    const original = signIn(STORED_ACCESS, "2020-01-01T00:00:00Z", email);
    const credential = join(home, "antigravity-oauth-token");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    writeFileSync(credential, original, { mode: 0o600 });
    expect(geminiCredentialHomes({ directory: base, found: false, stateDirectory: "", authDirectories: new Map() }, base))
      .toContain(home);
    const gateway = antigravityHome("2099-01-01T00:00:00Z", email);
    expect(scanGeminiHomes([gateway, home]).accounts.map(({ email, profile, home }) => ({ email, profile, home })))
      .toEqual([{ email, profile: "secondary", home: gateway }]);
    const agy = fakeAgy();
    const [reading] = await read(home, agy.command);
    const snapshot = sanitizePollSnapshot(reading, pollKey("gemini", email), NOW);
    expect(readFileSync(credential, "utf8")).toBe(original);
    expect(normalizeCodexLimits([snapshot]).map(({ name }) => name)).toEqual(["Gemini Secondary"]);
    const primary = { ...snapshot, account: "z-primary@example.com",
      usage: { ...snapshot.usage, accountEmail: "z-primary@example.com", profile: undefined } };
    expect(normalizeCodexLimits([snapshot, primary]).map(({ name, email }) => [name, email]))
      .toEqual([["Gemini Primary", "z-primary@example.com"], ["Gemini Secondary", email]]);
  });

  test("reads agy usage in an isolated home and renders the official windows", async () => {
    const home = antigravityHome();
    const tokenPath = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    const before = readFileSync(tokenPath, "utf8");
    const agy = fakeAgy();
    const [result] = await read(home, agy.command);
    expect(result?.usage.buckets).toHaveLength(4);
    expect(result?.usage.loginMethod).toBe("Antigravity · Dual pool");
    expect(result?.usage.week).toEqual({ "antigravity-gemini": [{ resetsAt: "2026-11-28T05:35:54.000Z", usedPercent: 20 }] });
    const [scratch, command, flag] = readFileSync(agy.log, "utf8").trim().split(" ");
    expect([command, flag]).toEqual(["usage", "--json"]);
    expect(scratch!.startsWith("/tmp/spendwatch-agy-")).toBe(true);
    expect(existsSync(scratch!)).toBe(false);
    expect(readFileSync(tokenPath, "utf8")).toBe(before);
    const html = renderLimitsHtml(normalizeCodexLimits([result!]), { generatedAt: NOW, nowMs: NOW });
    expect(html).toContain("Gemini models · 5-hour");
    expect(html).toContain("Antigravity · Dual pool");
    expect(html).not.toContain("data-utilization-key=");
    const windows = html.match(/<section class="limit gemini-headline[^>]*>[\s\S]*?<\/section>/g) ?? [];
    expect(windows).toHaveLength(4);
    expect(windows[0]).toContain('class="pace-marker');
    expect(windows[1]).toContain('class="pace-marker');
    expect(windows[2]).not.toContain('class="pace-marker');
    expect(windows[3]).not.toContain('class="pace-marker');
    expect(windows[2]).toContain("Timer starts on first use");
    const old = { ...result!, usage: { ...result!.usage, loginMethod: undefined } };
    expect(normalizeCodexLimits([old])[0]?.plan).toBe("Antigravity · Dual pool");
    const named = { ...result!, usage: { ...result!.usage, loginMethod: "Google AI Ultra" } };
    expect(normalizeCodexLimits([named])[0]?.plan).toBe("Google AI Ultra");
    expect(html).toContain("Gemini models · Weekly");
    expect(html).toContain("80% left");
    expect(html).toContain("94% left");
    expect(html).toContain("Claude &amp; GPT models · Weekly");
    expect(html).not.toContain("This week");
    for (const secret of [STORED_ACCESS, STORED_REFRESH, REFRESHED_ACCESS]) expect(html).not.toContain(secret);
  });

  test("restores the official paid tier without replacing the usage buckets", async () => {
    for (const tier of ["Google AI Ultra", "Antigravity Starter Quota"]) {
      const [result] = await read(antigravityHome(), fakeAgy().command, [], tier);
      expect(result?.usage.loginMethod).toBe(tier);
      expect(result?.usage.buckets).toHaveLength(4);
      expect(normalizeCodexLimits([result])[0]?.plan).toBe(tier);
    }
  });

  test("a sign-in agy cannot use is reported as needing sign-in", async () => {
    const home = antigravityHome("2026-11-27T00:00:00Z");
    const failures: GeminiReadFailure[] = [];
    const results = await read(home, fakeAgy(true).command, failures);
    expect(results).toEqual([]);
    expect(failures.map((failure) => [failure.email, failure.reason, failure.status])).toEqual([[ "user@example.com", "unauthenticated", 401 ]]);
  });
});
