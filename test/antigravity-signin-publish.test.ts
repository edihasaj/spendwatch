// The Gemini poll's side: one `currentGeminiCapacity` run reports each pinned profile's sign-in state to the coordinator,
// whatever the quota reads did. Runs against a fake coordinator, so no request leaves the test.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { currentGeminiCapacity, type GeminiReadFailure } from "../src/gemini-capacity";
import { antigravityProfileHome } from "../src/antigravity-profiles";
import { tempDir } from "./tmp";
import { signInJson } from "./antigravity-login-fake";

const GMAIL = "edihasaj@gmail.com";
const JOIN = "edi@joinfella.com";
const NOW = Date.parse("2026-12-08T10:00:00Z");
const COORDINATOR = "https://coordinator.example";
const FIELDS = ["provider", "device", "profile", "account", "signedInAs", "state", "checkedAt"];

function signedIn(base: string, profile: "primary" | "secondary", email: string): void {
  const home = antigravityProfileHome(profile, base);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "antigravity-oauth-token"), signInJson(email), { mode: 0o600 });
}

function signedOut(base: string, profile: "primary" | "secondary"): void {
  rmSync(join(antigravityProfileHome(profile, base), "antigravity-oauth-token"), { force: true });
}

const previousCache = process.env.SPENDWATCH_CAPACITY_CACHE;
afterEach(() => {
  if (previousCache === undefined) delete process.env.SPENDWATCH_CAPACITY_CACHE;
  else process.env.SPENDWATCH_CAPACITY_CACHE = previousCache;
});

function fixture() {
  const base = tempDir("spendwatch-signin-publish-");
  const pinsPath = join(base, "pins.json");
  writeFileSync(pinsPath, JSON.stringify({ version: 1, profiles: { primary: GMAIL, secondary: JOIN } }));
  const accessConfigPath = join(base, "cloudflare-access.json");
  writeFileSync(accessConfigPath, JSON.stringify({ origin: COORDINATOR, client_id: "client", client_secret: "secret" }));
  process.env.SPENDWATCH_CAPACITY_CACHE = join(base, "capacity-poll.db");
  const posts: Record<string, unknown>[] = [];
  const coordinatorFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${COORDINATOR}/api/capacity/poll/signin`) {
      posts.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true });
    }
    // Every quota claim is refused, so no provider is ever asked and only the sign-in notice is in play.
    return new Response("", { status: 503 });
  }) as unknown as typeof globalThis.fetch;
  // `null` means no device option at all, so the label comes from the environment alone.
  const run = async (coordinator: string = COORDINATOR, device: string | null = "studio") => {
    const failures: GeminiReadFailure[] = [];
    await currentGeminiCapacity(NOW, (failure) => failures.push(failure), {
      homes: [antigravityProfileHome("primary", base), antigravityProfileHome("secondary", base)],
      pinsPath,
      coordinator,
      device: device ?? undefined,
      accessConfigPath,
      fetch: coordinatorFetch,
      antigravityCommand: join(base, "no-agy"),
    });
    return failures;
  };
  return { base, posts, run };
}

const summary = (posts: Record<string, unknown>[]) => posts.map((post) => [post.device, post.profile, post.state, post.account, post.signedInAs ?? null]);

describe("the Gemini poll reports each pinned profile's sign-in", () => {
  test("a swapped profile and a matching one are both reported, with fixed fields only", async () => {
    const { base, posts, run } = fixture();
    signedIn(base, "primary", GMAIL);
    signedIn(base, "secondary", GMAIL);
    await run();
    expect(summary(posts)).toEqual([
      ["studio", "primary", "healthy", GMAIL, null],
      ["studio", "secondary", "swapped", JOIN, GMAIL],
    ]);
    for (const post of posts) {
      expect(Object.keys(post).every((key) => FIELDS.includes(key))).toBe(true);
      expect(post.checkedAt).toBe(new Date(NOW).toISOString());
    }
  });

  test("a correct sign-in is reported as healthy on the next poll, which clears the notice", async () => {
    const { base, posts, run } = fixture();
    signedIn(base, "primary", GMAIL);
    signedIn(base, "secondary", GMAIL);
    await run();
    posts.length = 0;
    signedIn(base, "secondary", JOIN);
    await run();
    expect(summary(posts)).toEqual([
      ["studio", "primary", "healthy", GMAIL, null],
      ["studio", "secondary", "healthy", JOIN, null],
    ]);
  });

  test("a profile signed out of its sign-in file is reported signed out, with no observed account", async () => {
    const { base, posts, run } = fixture();
    signedIn(base, "primary", GMAIL);
    signedOut(base, "secondary");
    await run();
    expect(summary(posts)).toEqual([
      ["studio", "primary", "healthy", GMAIL, null],
      ["studio", "secondary", "signed-out", JOIN, null],
    ]);
    expect(posts[1]).not.toHaveProperty("signedInAs");
  });

  test("a Mac with no valid device label reports nothing, and the quota run still completes", async () => {
    const { base, posts, run } = fixture();
    signedIn(base, "primary", GMAIL);
    signedIn(base, "secondary", GMAIL);
    const previous = process.env.SPENDWATCH_SOURCE_LABEL;
    process.env.SPENDWATCH_SOURCE_LABEL = "Not A Label";
    try {
      const failures = await run(COORDINATOR, null);
      expect(posts).toEqual([]);
      expect(failures.some((failure) => failure.reason === "account-changed")).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.SPENDWATCH_SOURCE_LABEL;
      else process.env.SPENDWATCH_SOURCE_LABEL = previous;
    }
  });

  test("no coordinator means nothing is sent, and the quota run still completes", async () => {
    const { base, posts, run } = fixture();
    signedIn(base, "primary", GMAIL);
    signedIn(base, "secondary", GMAIL);
    const failures = await run("");
    expect(posts).toEqual([]);
    expect(failures.some((failure) => failure.reason === "account-changed")).toBe(true);
  });

  test("an unreachable coordinator never fails the run, and the swap still reaches the failure report", async () => {
    const { base, run } = fixture();
    signedIn(base, "primary", GMAIL);
    signedIn(base, "secondary", GMAIL);
    unlinkSync(join(base, "cloudflare-access.json"));
    const failures = await run();
    expect(failures.some((failure) => failure.reason === "account-changed")).toBe(true);
  });
});
