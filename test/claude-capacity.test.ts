import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  classifyReadFailure,
  claudeCapacityFromUsage,
  claudeKeychainService,
  discoverClaudeProfiles,
  freshestCredentials,
  keychainAccountsFrom,
  needsRefresh,
  persistClaudeCredentials,
  preferUsableCredentials,
  refreshProfile,
  refreshedCredentialsFrom,
} from "../src/claude-capacity";
import { staleAfterMs, windowFreshness } from "../src/capacity-freshness";
import { tempDir } from "./tmp";

const usage = {
  five_hour: { utilization: 100, resets_at: "2026-08-18T16:09:59.773984+00:00" },
  seven_day: { utilization: 85, resets_at: "2026-08-19T09:59:59.774013+00:00" },
  seven_day_opus: null,
};

describe("Claude capacity", () => {
  test("maps the OAuth usage payload onto capacity windows", () => {
    const now = Date.parse("2026-08-18T15:30:00Z");
    const result = claudeCapacityFromUsage(usage, { email: "user@example.com", organization: "Personal", plan: "max" }, now);
    expect(result?.provider).toBe("claude");
    expect(result?.usage.primary).toEqual({
      usedPercent: 100,
      windowMinutes: 300,
      resetsAt: "2026-08-18T16:10:00.000Z",
    });
    expect(result?.usage.secondary?.windowMinutes).toBe(10080);
    expect(result?.usage.secondary?.usedPercent).toBe(85);
    // Sub-second drift between reads must not look like a new cycle.
    const later = claudeCapacityFromUsage(
      { ...usage, five_hour: { utilization: 100, resets_at: "2026-08-18T16:10:00.412773+00:00" } },
      { email: "user@example.com" },
      now,
    );
    expect(later?.usage.primary?.resetsAt).toBe(result?.usage.primary?.resetsAt);
    expect(result?.usage.tertiary).toBeNull();
    expect(result?.usage.updatedAt).toBe("2026-08-18T15:30:00.000Z");
    expect(result?.pace?.primary?.willLastToReset).toBe(false);
  });

  test("refuses payloads without a usable window or account", () => {
    expect(claudeCapacityFromUsage(usage, { email: "not-an-email" })).toBeUndefined();
    expect(claudeCapacityFromUsage({ five_hour: null, seven_day: null }, { email: "user@example.com" })).toBeUndefined();
    expect(claudeCapacityFromUsage(null, { email: "user@example.com" })).toBeUndefined();
  });

  test("collects promotional cloud credits and paid extra usage in dollars", () => {
    const result = claudeCapacityFromUsage({
      ...usage,
      iguana_necktie: {
        limit_dollars: 300,
        remaining_dollars: 215,
        resets_at: "2026-09-01T01:02:03.456789+00:00",
      },
      extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1234 },
    }, { email: "user@example.com" });

    expect(result?.usage.cloudCredits).toEqual({
      limitUsd: 300,
      remainingUsd: 215,
      expiresAt: "2026-09-01T01:02:03.456Z",
    });
    expect(result?.usage.extraUsage).toEqual({
      usedAmount: 12.34,
      limitAmount: 50,
      currency: "USD",
    });
  });

  test("derives promotional cloud-credit balance from used dollars", () => {
    const result = claudeCapacityFromUsage({
      ...usage,
      iguana_necktie: { limit_dollars: 300, used_dollars: 85 },
    }, { email: "user@example.com" });

    expect(result?.usage.cloudCredits).toEqual({ limitUsd: 300, remainingUsd: 215 });
  });

  test("drops malformed credit blocks without losing valid quota windows", () => {
    const invalidCloudBlocks = [
      { limit_dollars: 0, remaining_dollars: 0 },
      { limit_dollars: 100, remaining_dollars: 101 },
      { limit_dollars: "100", remaining_dollars: 50 },
      { limit_dollars: 300, used_dollars: null, remaining_dollars: 215 },
      { limit_dollars: 300, used_dollars: 85, remaining_dollars: null },
      { limit_dollars: Number.NaN, remaining_dollars: 50 },
      { limit_dollars: Infinity, remaining_dollars: 50 },
      { limit_dollars: 100, used_dollars: -1 },
      { limit_dollars: 100, remaining_dollars: -1 },
    ];
    for (const iguana_necktie of invalidCloudBlocks) {
      const result = claudeCapacityFromUsage({
        ...usage,
        iguana_necktie,
        extra_usage: { is_enabled: true, monthly_limit: "5000", used_credits: 1234 },
      }, { email: "user@example.com" });
      expect(result?.usage.primary).toEqual({
        usedPercent: 100,
        windowMinutes: 300,
        resetsAt: "2026-08-18T16:10:00.000Z",
      });
      expect(result?.usage.cloudCredits).toBeUndefined();
      expect(result?.usage.extraUsage).toBeUndefined();
    }
  });

  test("drops non-finite and negative extra usage without losing quota windows", () => {
    const invalidExtraUsageBlocks = [
      { is_enabled: true, monthly_limit: Number.NaN, used_credits: 1234 },
      { is_enabled: true, monthly_limit: Infinity, used_credits: 1234 },
      { is_enabled: true, monthly_limit: 5000, used_credits: -1 },
      { is_enabled: true, monthly_limit: -1, used_credits: 1234 },
      { is_enabled: true, monthly_limit: null, used_credits: 1234 },
    ];
    for (const extra_usage of invalidExtraUsageBlocks) {
      const result = claudeCapacityFromUsage({ ...usage, extra_usage }, { email: "user@example.com" });
      expect(result?.usage.primary).not.toBeNull();
      expect(result?.usage.extraUsage).toBeUndefined();
    }
  });

  test("ignores disabled extra usage while keeping its quota windows", () => {
    const result = claudeCapacityFromUsage({
      ...usage,
      extra_usage: { is_enabled: false, monthly_limit: 5000, used_credits: 1234 },
    }, { email: "user@example.com" });

    expect(result?.usage.primary).not.toBeNull();
    expect(result?.usage.extraUsage).toBeUndefined();
  });

  test("flags an exhausted extra-usage allowance the API reports as a disabled block with no amounts", () => {
    const exhausted = claudeCapacityFromUsage({
      ...usage,
      iguana_necktie: null,
      extra_usage: {
        is_enabled: false, monthly_limit: null, used_credits: null, currency: "USD",
        disabled_reason: "org_level_disabled_until", spend_limit_reached: true, credits_ever_enabled: true,
      },
    }, { email: "user@example.com" });
    expect(exhausted?.usage.creditsExhausted).toBe(true);
    expect(exhausted?.usage.extraUsage).toBeUndefined();
    expect(exhausted?.usage.primary).not.toBeNull();

    // A disabled block that never reached its limit is not an exhausted one, and live figures win over the flag.
    const never = claudeCapacityFromUsage({ ...usage, extra_usage: { is_enabled: false, spend_limit_reached: false } }, { email: "user@example.com" });
    expect(never?.usage).not.toHaveProperty("creditsExhausted");
    const live = claudeCapacityFromUsage({
      ...usage, extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 5000, spend_limit_reached: true },
    }, { email: "user@example.com" });
    expect(live?.usage.extraUsage).toEqual({ usedAmount: 50, limitAmount: 50, currency: "USD" });
    expect(live?.usage).not.toHaveProperty("creditsExhausted");
  });

  test("discovers the default profile and named profiles", () => {
    const base = tempDir("spendwatch-claude-");
    const write = (home: string, metadata: string, email: string, plan: string) => {
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, ".credentials.json"), JSON.stringify({
        claudeAiOauth: { accessToken: `token-${email}`, subscriptionType: plan },
      }));
      writeFileSync(metadata, JSON.stringify({ oauthAccount: { emailAddress: email, organizationName: "Personal" } }));
    };
    write(join(base, ".claude"), join(base, ".claude.json"), "default@example.com", "max");
    write(join(base, ".claude-work"), join(base, ".claude-work.json"), "work@example.com", "pro");
    mkdirSync(join(base, ".claude-empty"), { recursive: true });

    const profiles = discoverClaudeProfiles(base);
    expect(profiles.map((profile) => profile.identity.email)).toEqual(["default@example.com", "work@example.com"]);
    expect(profiles[1].token).toBe("token-work@example.com");
    expect(profiles[1].identity.plan).toBe("pro");
  });
});

describe("named Claude Keychain discovery", () => {
  test("a readable default login keeps the matching named profile when its Keychain is locked", () => {
    const base = tempDir("spendwatch-claude-locked-");
    const home = join(base, ".claude");
    mkdirSync(home);
    writeFileSync(join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "test" } }));
    const metadata = (emailAddress: string) => JSON.stringify({ oauthAccount: { emailAddress } });
    writeFileSync(join(base, ".claude.json"), metadata("first@example.com"));
    for (const [name, email] of [["primary", "FIRST@example.com"], ["secondary", "other@example.com"]]) {
      const named = join(base, ".claude-" + name);
      mkdirSync(named);
      writeFileSync(join(named, ".claude.json"), metadata(email));
    }
    const profiles = discoverClaudeProfiles(base, () => undefined);
    expect(profiles.map(p => [p.home, p.identity.email, p.identity.profile]))
      .toEqual([[home, "first@example.com", "primary"]]);
  });

  test("matches Claude Code's profile service names", () => {
    expect(claudeKeychainService()).toBe("Claude Code-credentials");
    expect(claudeKeychainService("/Users/example/.claude-secondary")).toBe("Claude Code-credentials-ffea7840");
    expect(claudeKeychainService("/Users/example/.claude-primary")).toBe("Claude Code-credentials-4635cdf2");
  });

  test("discovers a named Keychain login and retains its exact refresh locator", () => {
    const base = tempDir("spendwatch-named-keychain-");
    const home = join(base, ".claude-secondary");
    mkdirSync(home);
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "secondary@example.com" } }));
    const service = claudeKeychainService(home);
    const oauth = { accessToken: "secondary-token", refreshToken: "secondary-refresh", subscriptionType: "max", expiresAt: Date.now() + 3_600_000 };
    const credential = { locator: { service, account: "operator", path: "/test/login.keychain-db" }, wrapper: { claudeAiOauth: oauth }, oauth };
    const consulted: string[] = [];
    const read = (requested: string) => { consulted.push(requested); return requested === service ? { oauth, credential } : undefined; };
    const profiles = discoverClaudeProfiles(base, read);
    expect(consulted).toEqual([service]);
    expect(profiles).toHaveLength(1);
    expect(profiles[0].identity.email).toBe("secondary@example.com");
    expect(profiles[0].token).toBe("secondary-token");
    expect(profiles[0].keychainCredential).toBe(credential);
    expect(profiles[0].credentialsPath).toBeUndefined();

    const unrelated = discoverClaudeProfiles(base, requested => requested === "Claude Code-credentials" ? { oauth } : undefined);
    expect(unrelated).toEqual([]);
    writeFileSync(join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "file-token" } }));
    const fileProfiles = discoverClaudeProfiles(base, () => { throw new Error("File token must take precedence"); });
    expect(fileProfiles[0].token).toBe("file-token");
    expect(fileProfiles[0].credentialsPath).toBe(join(home, ".credentials.json"));
    expect(fileProfiles[0].keychainCredential).toBeUndefined();

    writeFileSync(join(home, ".credentials.json"), JSON.stringify({
      claudeAiOauth: { accessToken: "expired-file", refreshToken: "expired-refresh", expiresAt: Date.now() - 86_400_000 },
    }));
    const recovered = discoverClaudeProfiles(base, read);
    expect(recovered[0].token).toBe("secondary-token");
    expect(recovered[0].refreshToken).toBe("secondary-refresh");
    expect(recovered[0].keychainCredential).toBe(credential);
    expect(recovered[0].credentialsPath).toBeUndefined();
  });
});

describe("Claude token refresh", () => {
  const now = Date.parse("2026-08-21T07:00:00Z");

  test("refreshes before expiry rather than spending a 401 to find out", () => {
    const eightHours = now + 8 * 3_600_000;
    expect(needsRefresh(eightHours, now)).toBe(false);
    // Inside the skew window, so a slow collect cannot race the deadline.
    expect(needsRefresh(now + 4 * 60_000, now)).toBe(true);
    expect(needsRefresh(now - 1, now)).toBe(true);
    // An absent deadline is the exact shape that went stale unnoticed, so treat
    // unknown as due: one refresh writes a real deadline and settles it.
    expect(needsRefresh(undefined, now)).toBe(true);
    expect(needsRefresh(0, now)).toBe(true);
  });

  test("maps the token response, converting lifetimes to absolute deadlines", () => {
    const refreshed = refreshedCredentialsFrom({
      access_token: "new-access",
      refresh_token: "rotated-refresh",
      expires_in: 28_800,
      refresh_token_expires_in: 2_294_040,
      scope: "user:inference user:profile",
    }, now);
    expect(refreshed?.accessToken).toBe("new-access");
    expect(refreshed?.refreshToken).toBe("rotated-refresh");
    expect(refreshed?.expiresAt).toBe(now + 28_800_000);
    expect(refreshed?.scopes).toEqual(["user:inference", "user:profile"]);
  });

  test("refuses a response missing the rotated refresh token", () => {
    // Persisting an access token without its refresh token would strand the
    // account at the next expiry with no way back except a human login.
    expect(refreshedCredentialsFrom({ access_token: "a", expires_in: 100 }, now)).toBeUndefined();
    expect(refreshedCredentialsFrom({ refresh_token: "r", expires_in: 100 }, now)).toBeUndefined();
    expect(refreshedCredentialsFrom({ access_token: "a", refresh_token: "r" }, now)).toBeUndefined();
    expect(refreshedCredentialsFrom(undefined, now)).toBeUndefined();
  });

  test("writes credentials back without discarding unrelated fields", () => {
    const home = tempDir("claude-creds-");
    const path = join(home, ".credentials.json");
    writeFileSync(path, JSON.stringify({
      claudeAiOauth: { accessToken: "old", refreshToken: "old-r", expiresAt: 1, subscriptionType: "max", rateLimitTier: "tier-x" },
      somethingElse: { keep: true },
    }));
    persistClaudeCredentials(path, {
      accessToken: "new", refreshToken: "new-r", expiresAt: 42, refreshTokenExpiresAt: 99, scopes: ["a"],
    });
    const written = JSON.parse(readFileSync(path, "utf8"));
    expect(written.claudeAiOauth.accessToken).toBe("new");
    expect(written.claudeAiOauth.refreshToken).toBe("new-r");
    expect(written.claudeAiOauth.expiresAt).toBe(42);
    expect(written.claudeAiOauth.refreshTokenExpiresAt).toBe(99);
    // Claude Code owns these; clobbering them would break its own session.
    expect(written.claudeAiOauth.subscriptionType).toBe("max");
    expect(written.claudeAiOauth.rateLimitTier).toBe("tier-x");
    expect(written.somethingElse).toEqual({ keep: true });
  });

  test("never rotates a refresh grant when its profile cannot persist it", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response(JSON.stringify({}), { status: 500 });
    };
    try {
      const result = await refreshProfile({
        home: "/tmp/claude",
        token: "old-access",
        refreshToken: "old-refresh",
        identity: { email: "user@example.com" },
      });
      expect(result).toBeUndefined();
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("Claude read failures", () => {
  test("separates re-authentication from backing off", () => {
    // These three were indistinguishable as an empty array, which is how an
    // expired token spent nine hours looking exactly like a rate limit.
    expect(classifyReadFailure(401)).toBe("unauthenticated");
    expect(classifyReadFailure(403)).toBe("unauthenticated");
    expect(classifyReadFailure(429)).toBe("rate-limited");
    expect(classifyReadFailure(500)).toBe("unavailable");
    expect(classifyReadFailure(503)).toBe("unavailable");
  });
});

describe("Claude credential source", () => {
  const keychain = { accessToken: "from-keychain", subscriptionType: "max" };

  test("falls back to the Keychain when the file is a blank husk", () => {
    // Claude Code leaves this behind after moving the secret to the Keychain.
    const husk = { accessToken: "", refreshToken: "", expiresAt: 0, subscriptionType: "max" };
    expect(preferUsableCredentials(husk, () => keychain)).toBe(keychain);
    expect(preferUsableCredentials(undefined, () => keychain)).toBe(keychain);
  });

  test("keeps a usable file token instead of touching the Keychain", () => {
    const file = { accessToken: "from-file" };
    let consulted = false;
    expect(preferUsableCredentials(file, () => { consulted = true; return keychain; })).toBe(file);
    expect(consulted).toBe(false);
  });

  test("uses a newer Keychain login when a nonblank file login has expired", () => {
    const now = Date.parse("2026-11-08T09:00:00Z");
    const file = { accessToken: "expired-file", expiresAt: now - 86_400_000 };
    const current = { accessToken: "current-keychain", expiresAt: now + 3_600_000 };
    expect(preferUsableCredentials(file, () => current, now)).toBe(current);
    expect(preferUsableCredentials(file, () => undefined, now)).toBe(file);
    expect(preferUsableCredentials(file, () => ({ accessToken: "older", expiresAt: now - 172_800_000 }), now)).toBe(file);
    expect(preferUsableCredentials(file, () => ({ accessToken: "", expiresAt: now + 3_600_000 }), now)).toBe(file);
    expect(preferUsableCredentials(current, () => { throw new Error("Live file must take precedence"); }, now)).toBe(current);
  });

  test("keeps the husk when the Keychain yields nothing, so the caller still rejects it", () => {
    const husk = { accessToken: "" };
    expect(preferUsableCredentials(husk, () => undefined)).toBe(husk);
  });
});

describe("Keychain items for one service", () => {
  // Trimmed to the attributes the parser reads, in `security dump-keychain` order.
  const dump = [
    'keychain: "/Users/x/Library/Keychains/login.keychain-db"',
    'class: "genp"',
    'attributes:',
    '    "acct"<blob>="unknown"',
    '    "svce"<blob>="Claude Code-credentials"',
    'keychain: "/Users/x/Library/Keychains/login.keychain-db"',
    'class: "genp"',
    'attributes:',
    '    "acct"<blob>="someone"',
    '    "svce"<blob>="Other service"',
    'keychain: "/Users/x/Library/Keychains/login.keychain-db"',
    'class: "genp"',
    'attributes:',
    '    "acct"<blob>="dev"',
    '    "svce"<blob>="Claude Code-credentials"',
  ].join("\n");

  test("lists every account holding credentials for the service", () => {
    expect(keychainAccountsFrom(dump, "Claude Code-credentials")).toEqual(["unknown", "dev"]);
  });

  test("ignores other services and an empty dump", () => {
    expect(keychainAccountsFrom(dump, "Missing service")).toEqual([]);
    expect(keychainAccountsFrom("", "Claude Code-credentials")).toEqual([]);
  });

  test("picks the live credential over an orphan left by an earlier login", () => {
    // The orphan shadowed the real one for a week: every read returned HTTP 401.
    const now = Date.parse("2026-09-16T20:00:00Z");
    const orphan = { accessToken: "expired", expiresAt: Date.parse("2026-09-09T12:43:56Z") };
    const live = { accessToken: "current", expiresAt: Date.parse("2026-09-17T04:00:00Z") };
    expect(freshestCredentials([orphan, live], now)).toBe(live);
    expect(freshestCredentials([live, orphan], now)).toBe(live);
  });

  test("falls back to the furthest deadline when every item has expired", () => {
    const now = Date.parse("2026-09-16T20:00:00Z");
    const older = { accessToken: "a", expiresAt: Date.parse("2026-09-01T00:00:00Z") };
    const newer = { accessToken: "b", expiresAt: Date.parse("2026-09-09T00:00:00Z") };
    expect(freshestCredentials([newer, older], now)).toBe(newer);
  });

  test("skips husks and reports nothing when no item carries a token", () => {
    const now = Date.parse("2026-09-16T20:00:00Z");
    const husk = { accessToken: "", expiresAt: Date.parse("2026-09-30T00:00:00Z") };
    const live = { accessToken: "current", expiresAt: Date.parse("2026-09-17T04:00:00Z") };
    expect(freshestCredentials([husk, live], now)).toBe(live);
    expect(freshestCredentials([husk, undefined], now)).toBeUndefined();
    expect(freshestCredentials([], now)).toBeUndefined();
  });
});

describe("capacity freshness", () => {
  const now = Date.parse("2026-08-18T15:30:00Z");

  test("bounds the staleness budget to 5-7 minutes", () => {
    expect(staleAfterMs(300)).toBe(7 * 60_000);
    expect(staleAfterMs(60)).toBe(5 * 60_000);
    expect(staleAfterMs(10080)).toBe(7 * 60_000);
  });

  test("separates live, stale, and expired samples", () => {
    const session = { usedPercent: 14, windowMinutes: 300, resetsAt: "2026-08-18T18:00:00Z" };
    expect(windowFreshness(session, "2026-08-18T15:29:00Z", now)).toBe("live");
    expect(windowFreshness(session, "2026-08-18T15:00:00Z", now)).toBe("stale");
    expect(windowFreshness(session, undefined, now)).toBe("stale");
    expect(windowFreshness({ ...session, resetsAt: "2026-08-18T15:29:59Z" }, "2026-08-18T15:29:00Z", now)).toBe("expired");
  });
});

describe("Claude profile names", () => {
  test("a ~/.claude-<name> home reports its name; the default home reports none", async () => {
    const { claudeProfileName } = await import("../src/claude-capacity");
    expect(claudeProfileName("/Users/example/.claude-tertiary")).toBe("tertiary");
    expect(claudeProfileName("/Users/example/.claude")).toBeUndefined();
    expect(claudeProfileName("/Users/example/other")).toBeUndefined();
  });
});

test("a shared snapshot without a profile is labelled with this Mac's profile", async () => {
  const { withProfile, claudeCapacityFromUsage } = await import("../src/claude-capacity");
  const shared = claudeCapacityFromUsage({ five_hour: { utilization: 1, resets_at: null }, seven_day: { utilization: 2, resets_at: null } }, { email: "work@example.com" });
  expect(shared?.usage.profile).toBeUndefined();
  expect(withProfile(shared, "tertiary")?.usage.profile).toBe("tertiary");
  expect(withProfile(undefined, "tertiary")).toBeUndefined();
});
