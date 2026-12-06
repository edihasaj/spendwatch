// GateFox's Gemini provider signs in through Antigravity CLI (`agy`), so the Gemini card is read from that sign-in.
// These tests run the whole read against a local fake of Code Assist and a fake `agy`, and check the two properties
// that matter: the gateway's sign-in file is never written, and the disposable home `agy` refreshes in is removed.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { provisionStubKeychain, releaseStubKeychain, stubKeychainDirectory } from "../src/antigravity-keychain";
import { join } from "node:path";
import { currentGeminiCapacity, type GeminiReadFailure } from "../src/gemini-capacity";
import { antigravityUserAgent } from "../src/antigravity-capacity";
import { geminiCredentialHomes, scanGeminiHomes } from "../src/gemini-credential";
import { antigravityWeeklyCapped, geminiQuotaFromAntigravityModels, geminiQuotaFromRows, geminiWeekSummary, updateGeminiWeek } from "../src/gemini-quota";
import { carrySnapshot, pollKey, sanitizePollSnapshot } from "../src/capacity-poll";
import { normalizeCodexLimits, renderLimitsHtml } from "../src/limits";
import { geminiLimits } from "../src/gemini-capacity-card";
import { tempDir } from "./tmp";

const NOW = Date.parse("2026-11-28T01:00:00Z");
const STORED_ACCESS = "stored-antigravity-access";
const STORED_REFRESH = "stored-antigravity-refresh";
const REFRESHED_ACCESS = "refreshed-antigravity-access";

const MODELS = {
  "gemini-4-hydrogen-sonar": { quotaInfo: { remainingFraction: 0.8, resetTime: "2026-11-28T05:35:54Z" } },
  "gemini-3-flash": { quotaInfo: { remainingFraction: 0.8, resetTime: "2026-11-28T05:35:54Z" } },
  "gemini-3.1-flash-lite": { quotaInfo: { remainingFraction: 0.8, resetTime: "2026-11-28T05:35:54Z" } },
  "gemini-3.1-flash-image": { quotaInfo: { remainingFraction: 0.8, resetTime: "2026-11-28T05:35:54Z" } },
  "claude-opus-5-5-high": { quotaInfo: { remainingFraction: 1, resetTime: "2026-11-28T06:10:58Z" } },
  "gpt-oss-120b-medium": { quotaInfo: { remainingFraction: 1, resetTime: "2026-11-28T06:10:58Z" } },
  tab_flash_lite_preview: { quotaInfo: { remainingFraction: 1 } },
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

/** A fake `agy` that refreshes (or, with `refresh` false, leaves) the sign-in in its HOME and logs that HOME. */
function fakeAgy(refresh = true): { command: string; log: string } {
  const folder = tempDir("fake-agy-");
  const log = join(folder, "homes.log");
  const command = join(folder, "agy");
  const write = refresh
    ? `printf '%s' '${signIn(REFRESHED_ACCESS, "2099-01-01T00:00:00Z")}' > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"`
    : "true";
  // Also records the stub keychain folder's mode, so a test can see the read-only keychain was there while agy ran.
  writeFileSync(command, `#!/bin/sh\necho "$HOME $1" >> '${log}'\nstat -f '%Lp' "$HOME/Library/Keychains" >> '${log}.keychain' 2>/dev/null || echo none >> '${log}.keychain'\n${write}\n`);
  chmodSync(command, 0o755);
  return { command, log };
}

interface Call { path: string; body: unknown; auth: string; agent: string }
const servers: Array<{ stop(force?: boolean): void }> = [];
afterAll(() => { for (const server of servers) server.stop(true); });

function fakeCodeAssist(acceptOnly?: string): { url: string; calls: Call[] } {
  const calls: Call[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const auth = request.headers.get("authorization") ?? "";
      calls.push({ path, body: await request.json().catch(() => undefined), auth, agent: request.headers.get("user-agent") ?? "" });
      if (acceptOnly && auth !== `Bearer ${acceptOnly}`) return Response.json({ error: {} }, { status: 401 });
      if (path.endsWith(":loadCodeAssist")) {
        return Response.json({
          cloudaicompanionProject: "gentle-river-abc12",
          currentTier: { id: "free-tier", name: "Antigravity" },
          paidTier: { id: "g1-ultra-lite-tier", name: "Google AI Ultra" },
        });
      }
      if (path.endsWith(":fetchAvailableModels")) return Response.json({ models: MODELS, defaultAgentModelId: "x" });
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, calls };
}

async function read(home: string, url: string, command: string, failures: GeminiReadFailure[] = []) {
  process.env.SPENDWATCH_CAPACITY_CACHE = join(tempDir("antigravity-poll-"), "capacity-poll.db");
  return currentGeminiCapacity(NOW, (failure) => failures.push(failure), {
    homes: [home], codeAssistBaseUrl: url, antigravityCommand: command, coordinator: "",
  });
}

describe("Antigravity quota pools", () => {
  test("folds every model into its pool and skips internal models", () => {
    const quota = geminiQuotaFromAntigravityModels(MODELS, NOW)!;
    expect(quota.rows.map((row) => [row.label, row.usedPercent, row.windowMinutes, row.models.length]))
      .toEqual([["Gemini models", 20, 300, 4], ["Claude & GPT models", 0, 300, 2]]);
    expect(quota.headline?.family).toBe("antigravity-gemini");
    expect(quota.primary).toEqual({ usedPercent: 20, windowMinutes: 300, resetsAt: "2026-11-28T05:35:54.000Z" });
    expect(quota.secondary?.resetsAt).toBe("2026-11-28T06:10:58.000Z");
    // A cached snapshot of these rows survives the dashboard's re-validation.
    expect(geminiQuotaFromRows(quota.rows)?.rows.map((row) => row.label)).toEqual(["Gemini models", "Claude & GPT models"]);
  });

  test("a pool reads at its tightest model, and bad figures are dropped", () => {
    const quota = geminiQuotaFromAntigravityModels({
      "gemini-a": { quotaInfo: { remainingFraction: 0.9, resetTime: "2026-11-28T05:00:00Z" } },
      "gemini-b": { quotaInfo: { remainingFraction: 0.4, resetTime: "2026-11-28T05:00:00Z" } },
      "gemini-c": { quotaInfo: { remainingFraction: "nope", resetTime: "2026-11-28T05:00:00Z" } },
      "claude-x": { quotaInfo: { remainingFraction: 2, resetTime: "2026-11-28T05:00:00Z" } },
    }, NOW)!;
    expect(quota.rows.map((row) => [row.label, row.usedPercent, row.models])).toEqual([["Gemini models", 60, ["gemini-a", "gemini-b"]]]);
    expect(geminiQuotaFromAntigravityModels([], NOW)).toBeUndefined();
  });
});

describe("Antigravity card", () => {
  test("an untouched pool says its timer has not started, and the row repeats no percentage", () => {
    const untouched = geminiQuotaFromAntigravityModels({
      "gemini-3-flash": { quotaInfo: { remainingFraction: 1, resetTime: "2026-11-28T06:00:00Z" } },
    }, NOW)!;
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
    expect(card).toContain("Weekly limit reached");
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
    const google = fakeCodeAssist(REFRESHED_ACCESS);
    const [reading] = await read(home, google.url, agy.command);
    const snapshot = sanitizePollSnapshot(reading, pollKey("gemini", email), NOW);
    expect(readFileSync(credential, "utf8")).toBe(original);
    expect(normalizeCodexLimits([snapshot]).map(({ name }) => name)).toEqual(["Gemini Secondary"]);
    const primary = { ...snapshot, account: "z-primary@example.com",
      usage: { ...snapshot.usage, accountEmail: "z-primary@example.com", profile: undefined } };
    expect(normalizeCodexLimits([snapshot, primary]).map(({ name, email }) => [name, email]))
      .toEqual([["Gemini Primary", "z-primary@example.com"], ["Gemini Secondary", email]]);
  });

  test("a live token reads both pools without running agy", async () => {
    const home = antigravityHome();
    const google = fakeCodeAssist(STORED_ACCESS);
    const agy = fakeAgy();
    const results = await read(home, google.url, agy.command);
    expect(existsSync(agy.log)).toBe(false);
    expect(google.calls.map((call) => call.path)).toEqual(["/v1internal:loadCodeAssist", "/v1internal:fetchAvailableModels"]);
    expect(google.calls[0]!.body).toEqual({ metadata: { ideType: "ANTIGRAVITY", platform: "PLATFORM_UNSPECIFIED", pluginType: "GEMINI" } });
    expect(google.calls[1]!.body).toEqual({ project: "gentle-river-abc12" });
    expect(google.calls.every((call) => call.agent === antigravityUserAgent())).toBe(true);
    expect(results).toHaveLength(1);
    expect(results[0]!.account).toBe("user@example.com");
    expect(results[0]!.usage.loginMethod).toBe("Google AI Ultra");
    expect(results[0]!.usage.buckets.map((row) => row.label)).toEqual(["Gemini models", "Claude & GPT models"]);

    const html = renderLimitsHtml(normalizeCodexLimits([results[0]!]), { generatedAt: NOW, nowMs: NOW });
    expect(html).toContain("Gemini models");
    expect(html).toContain("80% left");
    expect(html).toContain("4 models");
    // The two pools are two bars, like Codex or Claude windows: no group headings and no repeated rows.
    expect(html).not.toContain('class="gemini-group"');
    expect(html.match(/class="limit gemini-headline/g)).toHaveLength(2);
    expect(html).toContain("Claude &amp; GPT models");
    expect(html).toContain('data-reset="2026-11-28T05:35:54.000Z"');
    expect(html).toContain("Timer starts on first use");
    // The collector folded the reading into the week: one Gemini window at 20%.
    expect(results[0]!.usage.week).toEqual({ "antigravity-gemini": [{ resetsAt: "2026-11-28T05:35:54.000Z", usedPercent: 20 }] });
    expect(html).toContain("This week");
    expect(html).toContain("Gemini 0.2 windows");
    for (const secret of [STORED_ACCESS, STORED_REFRESH]) expect(html).not.toContain(secret);
  });

  test("an expired token is refreshed by agy in a disposable home that is then removed", async () => {
    const home = antigravityHome("2026-11-27T18:53:37.228307+01:00");
    const tokenPath = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    const before = readFileSync(tokenPath, "utf8");
    const google = fakeCodeAssist(REFRESHED_ACCESS);
    const agy = fakeAgy();
    const results = await read(home, google.url, agy.command);
    expect(results[0]?.usage.buckets).toHaveLength(2);
    expect(google.calls.every((call) => call.auth === `Bearer ${REFRESHED_ACCESS}`)).toBe(true);
    const [scratch, argument] = readFileSync(agy.log, "utf8").trim().split(" ");
    expect(argument).toBe("models");
    expect(scratch!.startsWith("/tmp/spendwatch-agy-")).toBe(true);
    expect(existsSync(scratch!)).toBe(false);
    // On macOS agy ran beside a read-only stub keychain, so its keychain save failed without macOS's dialog.
    if (process.platform === "darwin") expect(readFileSync(`${agy.log}.keychain`, "utf8").trim()).toBe("500");
    // The gateway's sign-in is untouched: Spendwatch never writes it.
    expect(readFileSync(tokenPath, "utf8")).toBe(before);
    expect(JSON.stringify(results)).not.toContain(REFRESHED_ACCESS);
  });

  test("a sign-in agy cannot refresh is reported as needing sign-in", async () => {
    const home = antigravityHome("2026-11-27T00:00:00Z");
    const google = fakeCodeAssist(REFRESHED_ACCESS);
    const failures: GeminiReadFailure[] = [];
    const results = await read(home, google.url, fakeAgy(false).command, failures);
    expect(results).toEqual([]);
    expect(google.calls).toEqual([]);
    expect(failures.map((failure) => [failure.email, failure.reason, failure.status])).toEqual([["user@example.com", "unauthenticated", 401]]);
  });

  test("a 401 on a token that looked live is retried once after a refresh", async () => {
    const home = antigravityHome();
    const google = fakeCodeAssist(REFRESHED_ACCESS);
    const agy = fakeAgy();
    const results = await read(home, google.url, agy.command);
    expect(results).toHaveLength(1);
    expect(google.calls.map((call) => call.auth)).toEqual([`Bearer ${STORED_ACCESS}`, `Bearer ${REFRESHED_ACCESS}`, `Bearer ${REFRESHED_ACCESS}`]);
    expect(readFileSync(agy.log, "utf8").trim().split("\n")).toHaveLength(1);
  });
});
