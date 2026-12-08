// The sign-in state a Gemini poll publishes for each T3 Antigravity profile: how it is judged, what the coordinator accepts,
// and how a fresh state replaces or clears the collector's notice for the same device, profile and account.
import { describe, expect, test } from "bun:test";
import {
  mergeAuthentication,
  profileSignInStates,
  sanitizeSignInState,
  signInRequirement,
  SIGN_IN_STATE_MAX_AGE_MS,
  type SignInStateReport,
} from "../src/antigravity-signin-state";
import type { CapacityAuthenticationRequirement } from "../src/capacity-dashboard";
import { normalizeAuthenticationRequirements } from "../src/capacity-dashboard";

const GMAIL = "edihasaj@gmail.com";
const JOIN = "edi@joinfella.com";
const NOW = Date.parse("2026-12-08T10:00:00Z");
const CHECKED = new Date(NOW).toISOString();

const swapped: SignInStateReport = {
  provider: "gemini", device: "studio", profile: "secondary", account: JOIN, signedInAs: GMAIL, state: "swapped", checkedAt: CHECKED,
};

function valid(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    provider: "gemini", device: "studio", profile: "secondary", account: JOIN, signedInAs: GMAIL, state: "swapped", checkedAt: CHECKED,
    ...overrides,
  };
}

function refused(value: unknown): void {
  expect(() => sanitizeSignInState(value, NOW)).toThrow("invalid capacity sign-in state");
}

describe("judging each pinned profile", () => {
  test("a swapped profile names the account it is signed in as, and a matching profile is healthy", () => {
    const states = profileSignInStates({
      device: "studio",
      pins: { primary: GMAIL, secondary: JOIN },
      swaps: [{ profile: "secondary", observed: GMAIL, expected: JOIN }],
      observed: () => GMAIL,
      checkedAt: CHECKED,
    });
    expect(states).toEqual([
      { provider: "gemini", device: "studio", profile: "primary", account: GMAIL, state: "healthy", checkedAt: CHECKED },
      { provider: "gemini", device: "studio", profile: "secondary", account: JOIN, signedInAs: GMAIL, state: "swapped", checkedAt: CHECKED },
    ]);
  });

  test("a pinned profile with no readable sign-in is signed out, and the address is case-insensitive", () => {
    const states = profileSignInStates({
      device: "studio",
      pins: { primary: GMAIL, secondary: JOIN },
      swaps: [],
      observed: (profile) => (profile === "primary" ? "EDIHASAJ@gmail.com" : undefined),
      checkedAt: CHECKED,
    });
    expect(states.map((item) => [item.profile, item.state])).toEqual([["primary", "healthy"], ["secondary", "signed-out"]]);
    expect(states[1]).not.toHaveProperty("signedInAs");
  });

  test("an unpinned profile has no account to name, so it is not reported", () => {
    const states = profileSignInStates({
      device: "studio", pins: {}, swaps: [{ profile: "secondary", observed: GMAIL }], observed: () => GMAIL, checkedAt: CHECKED,
    });
    expect(states).toEqual([]);
  });
});

describe("what the coordinator accepts", () => {
  test("accepts each state with exactly the fields it carries", () => {
    expect(sanitizeSignInState(valid(), NOW)).toEqual(swapped);
    expect(sanitizeSignInState(valid({ state: "signed-out", signedInAs: undefined }), NOW)).toEqual({ ...swapped, state: "signed-out", signedInAs: undefined });
    const healthy = sanitizeSignInState(valid({ state: "healthy", signedInAs: undefined, account: GMAIL }), NOW);
    expect(healthy).not.toHaveProperty("signedInAs");
    expect(healthy.state).toBe("healthy");
  });

  test("refuses an unknown profile", () => {
    refused(valid({ profile: "tertiary" }));
    refused(valid({ profile: "../secondary" }));
  });

  test("refuses another provider", () => {
    refused(valid({ provider: "codex" }));
    refused(valid({ provider: undefined }));
  });

  test("refuses any field outside the fixed set, such as a token or a path", () => {
    refused(valid({ token: "ya29.secret" }));
    refused(valid({ path: "/Users/edi/.t3/userdata" }));
  });

  test("requires a device label of a-z, 0-9 and hyphens, starting with a letter or digit", () => {
    expect(sanitizeSignInState(valid({ device: "macbook-server" }), NOW).device).toBe("macbook-server");
    expect(sanitizeSignInState(valid({ device: "a".repeat(63) }), NOW).device).toHaveLength(63);
    refused(valid({ device: undefined }));
    refused(valid({ device: "" }));
    refused(valid({ device: "Studio" }));
    refused(valid({ device: "-studio" }));
    refused(valid({ device: "edi's mac" }));
    refused(valid({ device: "mac.local" }));
    refused(valid({ device: "a".repeat(64) }));
    refused(valid({ device: 7 }));
  });

  test("refuses a malformed account or observed address", () => {
    refused(valid({ account: "not an address" }));
    refused(valid({ account: 42 }));
    refused(valid({ signedInAs: "someone else" }));
    refused(valid({ account: `${"a".repeat(320)}@example.com` }));
  });

  test("refuses a state that does not match the fields it carries", () => {
    refused(valid({ state: "unknown" }));
    refused(valid({ state: undefined }));
    refused(valid({ signedInAs: undefined }));
    refused(valid({ signedInAs: JOIN.toUpperCase() }));
    refused(valid({ state: "signed-out" }));
    refused(valid({ state: "healthy" }));
  });

  test("refuses a missing, unparsable or future timestamp", () => {
    refused(valid({ checkedAt: undefined }));
    refused(valid({ checkedAt: "yesterday" }));
    refused(valid({ checkedAt: new Date(NOW + 10 * 60_000).toISOString() }));
  });

  test("refuses a non-object body", () => {
    refused(undefined);
    refused(null);
    refused([]);
    refused("swapped");
  });

  test("a timestamp a few minutes ahead is clock skew, not a refusal", () => {
    expect(sanitizeSignInState(valid({ checkedAt: new Date(NOW + 2 * 60_000).toISOString() }), NOW).state).toBe("swapped");
  });
});

describe("what the page shows", () => {
  test("a swapped state becomes an account requirement on its device", () => {
    expect(signInRequirement(swapped)).toEqual({ provider: "gemini", device: "studio", account: JOIN, profile: "secondary", signedInAs: GMAIL });
  });

  test("a signed-out state has no observed account, and a healthy state shows nothing", () => {
    expect(signInRequirement({ ...swapped, state: "signed-out", signedInAs: undefined }))
      .toEqual({ provider: "gemini", device: "studio", account: JOIN, profile: "secondary" });
    expect(signInRequirement({ ...swapped, state: "healthy", signedInAs: undefined, account: GMAIL })).toBeUndefined();
  });

  test("a fresh swap replaces the collector's notice for the same profile and account", () => {
    const collected = normalizeAuthenticationRequirements([
      { kind: "authentication-required", provider: "gemini", device: "studio", account: JOIN, profile: "secondary", signedInAs: "old@example.com" },
    ]);
    const merged = mergeAuthentication(collected, [swapped]);
    expect(merged).toEqual([{ provider: "gemini", device: "studio", account: JOIN, profile: "secondary", signedInAs: GMAIL }]);
  });

  test("a fresh healthy state clears the collector's notice for that account", () => {
    const collected = normalizeAuthenticationRequirements([
      { kind: "authentication-required", provider: "gemini", device: "studio", account: JOIN, profile: "secondary", signedInAs: GMAIL },
    ]);
    const healthy: SignInStateReport = { ...swapped, state: "healthy", signedInAs: undefined, account: JOIN };
    expect(mergeAuthentication(collected, [healthy])).toEqual([]);
  });

  test("a healthy state clears only the notice from its own device", () => {
    const studio = normalizeAuthenticationRequirements([
      { kind: "authentication-required", provider: "gemini", device: "studio", account: JOIN, profile: "secondary", signedInAs: GMAIL },
    ]);
    const macbook = normalizeAuthenticationRequirements([
      { kind: "authentication-required", provider: "gemini", device: "macbook", account: JOIN, profile: "secondary", signedInAs: GMAIL },
    ]);
    const healthy: SignInStateReport = { ...swapped, device: "studio", state: "healthy", signedInAs: undefined, account: JOIN };
    expect(mergeAuthentication([...studio, ...macbook], [healthy])).toEqual(macbook);
  });

  test("a notice for another account or another provider is left alone", () => {
    const other: CapacityAuthenticationRequirement = { provider: "gemini", device: "studio", account: "other@example.com", profile: "secondary", signedInAs: GMAIL };
    const codex: CapacityAuthenticationRequirement = { provider: "codex", device: "studio", profile: "work" };
    const healthy: SignInStateReport = { ...swapped, state: "healthy", signedInAs: undefined, account: JOIN };
    expect(mergeAuthentication([other, codex], [healthy])).toEqual([other, codex]);
  });

  test("the staleness window is ten minutes, five of the two-minute poll cycles", () => {
    expect(SIGN_IN_STATE_MAX_AGE_MS).toBe(10 * 60_000);
  });
});
