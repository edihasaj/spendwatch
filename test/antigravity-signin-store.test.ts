// The coordinator side of a profile's sign-in state: validated writes, freshness at read time, the POST route's answers,
// and the hosted Capacity page showing (and clearing) the banner from what was stored.
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCapacityPageRenderer } from "../src/capacity-page";
import { CapacityPollStore, ReconnectingPollStore } from "../src/capacity-poll";
import { geminiCapacityResult } from "../src/gemini-capacity";
import { geminiQuotaFromAntigravityUsage } from "../src/gemini-quota";
import { SIGN_IN_STATE_MAX_AGE_MS } from "../src/antigravity-signin-state";
import { freshSignInStates, handleSignInPublish, recordSignInState } from "../src/antigravity-signin-store";
import { tempDir } from "./tmp";

const GMAIL = "edihasaj@gmail.com";
const JOIN = "edi@joinfella.com";
const NOW = Date.parse("2026-12-08T10:00:00Z");
const OLD = Date.parse("2026-12-08T09:00:00Z");

const USAGE = {
  status: "SUCCESS",
  command: { name: "usage", data: { groups: [
    { name: "Gemini Models", buckets: [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.94, reset_time: "2026-12-12T04:00:00Z" },
      { id: "gemini-5h", window: "5h", remaining_fraction: 0.8, reset_time: "2026-12-08T13:00:00Z" },
    ] },
  ] } },
};

function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    provider: "gemini", device: "studio", profile: "secondary", account: JOIN, signedInAs: GMAIL, state: "swapped",
    checkedAt: new Date(NOW).toISOString(), ...overrides,
  };
}

function store(): CapacityPollStore {
  return new CapacityPollStore(join(tempDir("spendwatch-signin-store-"), "capacity.db"));
}

describe("writing a sign-in state", () => {
  test("a valid state is stored, and a refused one leaves the table as it was", () => {
    const polls = store();
    recordSignInState(polls.db, body(), NOW);
    expect(() => recordSignInState(polls.db, body({ profile: "tertiary" }), NOW)).toThrow("invalid capacity sign-in state");
    expect(() => recordSignInState(polls.db, body({ token: "x" }), NOW)).toThrow("invalid capacity sign-in state");
    expect(freshSignInStates(polls.db, NOW).map((item) => [item.profile, item.state])).toEqual([["secondary", "swapped"]]);
    polls.close();
  });

  test("the same profile on two devices is two rows, and each device's newer state replaces only its own", () => {
    const polls = store();
    recordSignInState(polls.db, body(), NOW);
    recordSignInState(polls.db, body({ device: "macbook", state: "healthy", signedInAs: undefined, account: JOIN }), NOW);
    const states = freshSignInStates(polls.db, NOW).map((item) => [item.device, item.state]).sort();
    expect(states).toEqual([["macbook", "healthy"], ["studio", "swapped"]]);
    polls.close();
  });

  test("a newer state replaces the row, and a reading older than the stored one never does", () => {
    const polls = store();
    recordSignInState(polls.db, body({ state: "healthy", signedInAs: undefined, account: JOIN, checkedAt: new Date(NOW).toISOString() }), NOW);
    recordSignInState(polls.db, body({ checkedAt: new Date(NOW - 60_000).toISOString() }), NOW);
    expect(freshSignInStates(polls.db, NOW).map((item) => item.state)).toEqual(["healthy"]);
    recordSignInState(polls.db, body({ checkedAt: new Date(NOW + 60_000).toISOString() }), NOW);
    expect(freshSignInStates(polls.db, NOW + 60_000).map((item) => item.state)).toEqual(["swapped"]);
    polls.close();
  });

  test("a state older than the staleness window is ignored at read time", () => {
    const polls = store();
    recordSignInState(polls.db, body({ checkedAt: new Date(NOW - SIGN_IN_STATE_MAX_AGE_MS - 1).toISOString() }), NOW - SIGN_IN_STATE_MAX_AGE_MS - 1);
    expect(freshSignInStates(polls.db, NOW)).toEqual([]);
    recordSignInState(polls.db, body({ checkedAt: new Date(NOW - SIGN_IN_STATE_MAX_AGE_MS + 60_000).toISOString() }), NOW);
    expect(freshSignInStates(polls.db, NOW).map((item) => item.state)).toEqual(["swapped"]);
    polls.close();
  });

  test("a database that has never held a state reads as no states", () => {
    const polls = store();
    expect(freshSignInStates(polls.db, NOW)).toEqual([]);
    polls.close();
  });
});

describe("POST /api/capacity/poll/signin", () => {
  function request(payload: unknown): Request {
    return new Request("https://spendwatch.example/api/capacity/poll/signin", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
  }

  test("answers 200 for a valid state and stores it", async () => {
    const source = new ReconnectingPollStore(join(tempDir("spendwatch-signin-route-"), "capacity.db"));
    const response = await handleSignInPublish(request(body()), source, NOW);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(source.use((store) => freshSignInStates(store.db, NOW)).map((item) => item.profile)).toEqual(["secondary"]);
    source.close();
  });

  test("answers 400 for an unknown profile or a malformed state, without echoing the input", async () => {
    const source = new ReconnectingPollStore(join(tempDir("spendwatch-signin-route-"), "capacity.db"));
    for (const payload of [body({ profile: "tertiary" }), body({ state: "unknown" }), body({ signedInAs: "someone" })]) {
      const response = await handleSignInPublish(request(payload), source, NOW);
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(GMAIL);
    }
    const garbled = await handleSignInPublish(new Request("https://x.example/api/capacity/poll/signin", { method: "POST", body: "{" }), source, NOW);
    expect(garbled.status).toBe(400);
    source.close();
  });

  test("answers 413 for an oversized body", async () => {
    const source = new ReconnectingPollStore(join(tempDir("spendwatch-signin-route-"), "capacity.db"));
    const response = await handleSignInPublish(request({ padding: "x".repeat(20_000) }), source, NOW);
    expect(response.status).toBe(413);
    source.close();
  });
});

describe("the hosted Capacity page", () => {
  function page(stored: Record<string, unknown>[], collected: unknown[] = []): { html: string; render: (nowMs: number) => string; polls: CapacityPollStore } {
    const dir = tempDir("spendwatch-signin-page-");
    const capacityPath = join(dir, "limits.json");
    const quota = geminiQuotaFromAntigravityUsage(USAGE, OLD)!;
    const snapshot = geminiCapacityResult(quota, { email: JOIN, tier: "Google AI Ultra" }, OLD)!;
    snapshot.usage.profile = "secondary";
    writeFileSync(capacityPath, JSON.stringify([snapshot, ...collected]));
    const databasePath = join(dir, "capacity.db");
    const polls = new CapacityPollStore(databasePath);
    for (const payload of stored) recordSignInState(polls.db, payload, NOW);
    const render = createCapacityPageRenderer(capacityPath, databasePath);
    return { html: render(NOW), render, polls };
  }

  test("a swapped profile shows the banner with the exact command and the observed account, and the card says so", () => {
    const { html, polls } = page([body()]);
    expect(html).toContain('data-auth-provider="gemini" data-auth-profile="secondary"');
    expect(html).toContain("Antigravity Secondary · edi@joinfella.com on studio — T3 is running as edihasaj@gmail.com — sign in again");
    expect(html).not.toContain(" on undefined");
    expect(html).toContain("<code>spendwatch antigravity-login --profile secondary</code>");
    expect(html).toContain("T3 is running as edihasaj@gmail.com — sign in again");
    polls.close();
  });

  test("a signed-out profile shows the signed-out banner and the card says signed out", () => {
    const { html, polls } = page([body({ state: "signed-out", signedInAs: undefined })]);
    expect(html).toContain("Antigravity Secondary · edi@joinfella.com on studio — signed out — sign in again");
    expect(html).toContain("Signed out — sign in again");
    expect(html).toContain("<code>spendwatch antigravity-login --profile secondary</code>");
    polls.close();
  });

  test("a healthy state after a correct sign-in clears the banner", () => {
    const { polls, render } = page([body()]);
    expect(render(NOW)).toContain("T3 is running as edihasaj@gmail.com");
    recordSignInState(polls.db, body({ state: "healthy", signedInAs: undefined, account: JOIN, checkedAt: new Date(NOW + 2 * 60_000).toISOString() }), NOW + 2 * 60_000);
    const cleared = render(NOW + 2 * 60_000);
    expect(cleared).not.toContain("Authentication required");
    expect(cleared).not.toContain("antigravity-login");
    polls.close();
  });

  test("a stale swap no longer shows a banner", () => {
    const { polls, render } = page([body({ checkedAt: new Date(OLD).toISOString() })]);
    expect(render(NOW)).not.toContain("Authentication required");
    polls.close();
  });

  test("a fresh coordinator state replaces the collector's notice for the same profile and account", () => {
    const collectorNotice = { kind: "authentication-required", provider: "gemini", device: "studio", account: JOIN, profile: "secondary", signedInAs: "old@example.com" };
    const { html, polls } = page([body()], [collectorNotice]);
    expect(html).toContain("T3 is running as edihasaj@gmail.com");
    expect(html).not.toContain("old@example.com");
    expect(html.match(/data-auth-profile="secondary"/g)).toHaveLength(1);
    polls.close();
  });

  test("a healthy state clears only its own device's notice; another Mac's notice for the same profile stays", () => {
    const studioNotice = { kind: "authentication-required", provider: "gemini", device: "studio", account: JOIN, profile: "secondary", signedInAs: GMAIL };
    const macbookNotice = { kind: "authentication-required", provider: "gemini", device: "macbook", account: JOIN, profile: "secondary", signedInAs: GMAIL };
    const { html, polls, render } = page([body({ device: "studio", state: "healthy", signedInAs: undefined })], [studioNotice, macbookNotice]);
    expect(html).not.toContain(" on studio");
    expect(html).toContain("on macbook");
    expect(render(NOW)).toContain("Authentication required");
    polls.close();
  });
});
