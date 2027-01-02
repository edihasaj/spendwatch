// `spendwatch antigravity-login` runs the official agy through a fake that speaks the same JSON-RPC lines. These tests
// check the properties that matter: a wrong account never reaches the profile file, a pasted callback is only ever
// delivered to agy's own loopback listener, and the agy child and the disposable home are gone however the flow ends.
import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loginAntigravityProfile, AntigravityLoginError, type AntigravityLoginOptions } from "../src/antigravity-login";
import { antigravityProfileHome, type AntigravityProfile } from "../src/antigravity-profiles";
import { tempDir } from "./tmp";
import {
  ACCESS_TOKEN,
  REDIRECT_PORT,
  SIGN_IN_STATE,
  fakeAgy,
  signInJson,
  signInUrl,
  type FakeAgyOptions,
} from "./antigravity-login-fake";

const EXPECTED = "edi@joinfella.com";
const OLD_ACCESS = "PROFILE-OLD-ACCESS-0001";

interface Fixture {
  base: string;
  pinsPath: string;
  scratch: () => string;
}

function fixture(): Fixture {
  const base = tempDir("antigravity-login-base-");
  for (const profile of ["primary", "secondary"] as const) mkdirSync(antigravityProfileHome(profile, base), { recursive: true });
  const pinsPath = join(tempDir("antigravity-login-pins-"), "antigravity-profiles.json");
  const scratch = () => {
    const directory = join(tempDir("antigravity-login-scratch-"), "run");
    mkdirSync(directory, { mode: 0o700 });
    return directory;
  };
  return { base, pinsPath, scratch };
}

function profileFile(base: string, profile: AntigravityProfile = "secondary"): string {
  return join(antigravityProfileHome(profile, base), "antigravity-oauth-token");
}

/** The profile as the T3 provider left it: signed in, with an older token than any the login would store. */
function signedInProfile(base: string, email: string, profile: AntigravityProfile = "secondary"): string {
  const file = profileFile(base, profile);
  writeFileSync(file, signInJson(email, OLD_ACCESS), { mode: 0o600 });
  return readFileSync(file, "utf8");
}

function setup(fake: Partial<FakeAgyOptions> & { email?: string } = {}, overrides: Partial<AntigravityLoginOptions> = {}) {
  const env = fixture();
  const logged: string[] = [];
  const agy = fakeAgy({ email: fake.email ?? EXPECTED, ...fake }, env.scratch);
  const options: AntigravityLoginOptions = {
    profile: "secondary",
    expected: EXPECTED,
    command: "/unused/agy",
    pinsPath: env.pinsPath,
    timeoutMs: 5_000,
    open: true,
    log: (line) => logged.push(line),
    base: env.base,
    seams: agy.seams,
    ...overrides,
  };
  return { env, agy, options, logged };
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the login to fail");
}

function expectSettled(agy: ReturnType<typeof fakeAgy>): void {
  for (const child of agy.children) expect(child.signals.length).toBeGreaterThan(0);
  for (const scratch of agy.scratches) expect(existsSync(scratch)).toBe(false);
}

describe("antigravity login: the happy path", () => {
  test("writes the verified sign-in, pins the account and reports the tier", async () => {
    const { env, agy, options, logged } = setup();
    signedInProfile(env.base, EXPECTED);
    const result = await loginAntigravityProfile(options);

    expect(result).toEqual({ profile: "secondary", email: EXPECTED, tier: "Google AI Ultra" });
    expect(readFileSync(profileFile(env.base), "utf8")).toBe(signInJson(EXPECTED));
    expect(statSync(profileFile(env.base)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(env.pinsPath, "utf8")).profiles).toEqual({ secondary: EXPECTED });
    expect(agy.opened).toEqual([signInUrl()]);
    expect(logged.join("\n")).not.toContain(ACCESS_TOKEN);
    expectSettled(agy);
  });

  test("runs agy against a disposable gemini directory, never the profile's own", async () => {
    const { env, agy, options } = setup();
    await loginAntigravityProfile(options);

    const [child] = agy.children;
    const geminiDir = child!.args[child!.args.indexOf("--gemini-dir") + 1]!;
    expect(child!.args.slice(0, 1)).toEqual(["acp"]);
    expect(child!.args.slice(-2)).toEqual(["--app-data-dir", "antigravity-acp"]);
    expect(geminiDir.startsWith(env.base)).toBe(false);
    expect(child!.env.GEMINI_HOME).toBe(geminiDir);
    expect(child!.env.AGY_ACP_FORCE_FILE_STORAGE).toBe("1");
    expect(child!.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    expect(child!.env.PATH!.split(":")[0]!.endsWith("/shim")).toBe(true);
  });

  test("reads the new sign-in from the disposable profile file when the keychain save did not happen", async () => {
    const { env, options } = setup({ keychainFile: true });
    signedInProfile(env.base, EXPECTED);
    const result = await loginAntigravityProfile(options);
    expect(result.email).toBe(EXPECTED);
    expect(readFileSync(profileFile(env.base), "utf8")).toBe(signInJson(EXPECTED));
  });

  test("accepts the keyring's base64 wrapper around the keychain value", async () => {
    const { env, options } = setup({ keyringBase64: true });
    signedInProfile(env.base, EXPECTED);
    expect((await loginAntigravityProfile(options)).email).toBe(EXPECTED);
  });
});

describe("antigravity login: pasted callbacks", () => {
  test("delivers the one callback of this sign-in and rejects every other line without echoing it", async () => {
    const good = `http://localhost:${REDIRECT_PORT}/auth/callback?code=%20CODE-SYNTHETIC-0001%C2%A0&state=${SIGN_IN_STATE}`;
    const bad = [
      `https://localhost:${REDIRECT_PORT}/auth/callback?code=BAD-1&state=${SIGN_IN_STATE}`,
      `http://evil.example:${REDIRECT_PORT}/auth/callback?code=BAD-2&state=${SIGN_IN_STATE}`,
      `http://localhost:4000/auth/callback?code=BAD-3&state=${SIGN_IN_STATE}`,
      `http://localhost:${REDIRECT_PORT}/auth/callback?code=BAD-4&state=other-state`,
      `http://localhost:${REDIRECT_PORT}/elsewhere?code=BAD-5&state=${SIGN_IN_STATE}`,
      `http://user:pass@localhost:${REDIRECT_PORT}/auth/callback?code=BAD-6&state=${SIGN_IN_STATE}`,
      `http://localhost:${REDIRECT_PORT}/auth/callback?code=&state=${SIGN_IN_STATE}`,
      `http://localhost:${REDIRECT_PORT}/auth/callback?error=%C2%A0&state=${SIGN_IN_STATE}`,
    ];
    async function* lines() {
      for (const line of bad) yield line;
      yield good;
    }
    const { env, agy, options, logged } = setup({ mode: "callback" }, { paste: lines() });
    signedInProfile(env.base, EXPECTED);
    const result = await loginAntigravityProfile(options);

    expect(result.email).toBe(EXPECTED);
    expect(agy.fetched).toEqual([good]);
    expect(logged.filter((line) => line.includes("not this sign-in's callback URL"))).toHaveLength(bad.length);
    expect(logged.join("\n")).not.toContain("CODE-SYNTHETIC-0001");
    expect(logged.join("\n")).not.toContain("BAD-");
  });
});

describe("antigravity login: refusals leave the profile and its pin untouched", () => {
  test("refuses a sign-in for another account, and changes neither the file nor the pin", async () => {
    const { env, agy, options } = setup({ email: "someone@else.example" });
    const before = signedInProfile(env.base, EXPECTED);
    const error = await rejection(loginAntigravityProfile(options));

    expect(error).toBeInstanceOf(AntigravityLoginError);
    expect(error.message).toBe(`agy signed in as someone@else.example, not ${EXPECTED}; Antigravity Secondary was not changed`);
    expect(readFileSync(profileFile(env.base), "utf8")).toBe(before);
    expect(existsSync(env.pinsPath)).toBe(false);
    expectSettled(agy);
  });

  test("refuses an account another profile is pinned to, before agy starts", async () => {
    const { env, agy, options } = setup();
    writeFileSync(env.pinsPath, JSON.stringify({ version: 1, profiles: { primary: EXPECTED } }));
    const error = await rejection(loginAntigravityProfile(options));

    expect(error.message).toBe(`${EXPECTED} is pinned to Antigravity Primary; Antigravity Secondary cannot take that account`);
    expect(agy.children).toHaveLength(0);
  });

  test("refuses a sign-in file that is a symbolic link, before agy starts", async () => {
    const { env, agy, options } = setup();
    const target = join(env.base, "elsewhere-token");
    writeFileSync(target, signInJson(EXPECTED, OLD_ACCESS), { mode: 0o600 });
    symlinkSync(target, profileFile(env.base));
    const error = await rejection(loginAntigravityProfile(options));

    expect(error.message).toBe("Antigravity Secondary's sign-in file was refused: symlink");
    expect(lstatSync(profileFile(env.base)).isSymbolicLink()).toBe(true);
    expect(agy.children).toHaveLength(0);
  });

  test("refuses a profile whose T3 home was never created", async () => {
    const { options, agy } = setup({}, { profile: "primary", base: tempDir("antigravity-login-empty-") });
    const error = await rejection(loginAntigravityProfile(options));
    expect(error.message).toBe("Antigravity Primary has no Antigravity home yet; start its T3 provider once");
    expect(agy.children).toHaveLength(0);
  });

  test("refuses to run anywhere but macOS, and still removes what it made", async () => {
    const { options, agy } = setup();
    const error = await rejection(loginAntigravityProfile({ ...options, seams: { ...agy.seams, platform: "linux" } }));
    expect(error.message).toBe("Antigravity sign-in needs macOS");
    expect(agy.children).toHaveLength(0);
  });

  test("reports a refused sign-in from agy without changing anything", async () => {
    const { env, agy, options } = setup({ mode: "refuse" });
    const before = signedInProfile(env.base, EXPECTED);
    const error = await rejection(loginAntigravityProfile(options));
    expect(error.message).toBe("agy could not finish the sign-in");
    expect(readFileSync(profileFile(env.base), "utf8")).toBe(before);
    expectSettled(agy);
  });

  test("reports an agy that exits before the sign-in finishes", async () => {
    const { env, agy, options } = setup({ mode: "exit" });
    signedInProfile(env.base, EXPECTED);
    const error = await rejection(loginAntigravityProfile(options));
    expect(error.message).toBe("agy stopped before the sign-in finished");
    expectSettled(agy);
  });

  test("gives up at the timeout and kills agy", async () => {
    const { env, agy, options } = setup({ mode: "silent" }, { timeoutMs: 300 });
    signedInProfile(env.base, EXPECTED);
    const error = await rejection(loginAntigravityProfile(options));
    // The URL wait and the finish wait share one deadline. Which of them reaches it depends on how soon agy prints
    // the URL, which a loaded machine can delay past a 300 ms budget. Both are a timeout; what this test pins is
    // that the command gives up at the deadline, kills agy and leaves the profile alone.
    expect(["the sign-in did not finish in time", "agy did not print a sign-in URL in time"]).toContain(error.message);
    expectSettled(agy);
    expect(readFileSync(profileFile(env.base), "utf8")).toBe(signInJson(EXPECTED, OLD_ACCESS));
  });

  test("an interrupt cancels the sign-in, kills agy and removes the disposable home", async () => {
    const { env, agy, options } = setup({ mode: "silent" }, { timeoutMs: 5_000 });
    signedInProfile(env.base, EXPECTED);
    const controller = new AbortController();
    // Cancel once agy is actually waiting for the sign-in, not after a fixed delay that a loaded machine can overrun.
    const running = rejection(loginAntigravityProfile({ ...options, signal: controller.signal }));
    for (const deadline = Date.now() + 10_000; agy.children.length === 0 && Date.now() < deadline;) await Bun.sleep(5);
    expect(agy.children).toHaveLength(1);
    controller.abort();
    const error = await running;
    expect(error.message).toBe("Sign-in cancelled");
    expectSettled(agy);
  });
});

describe("antigravity login: a pin that cannot be written after the profile was", () => {
  test("says the profile WAS updated and the pin was NOT written, and keeps the new sign-in in the profile", async () => {
    const { env, agy, options } = setup();
    signedInProfile(env.base, EXPECTED);
    // A pin file that is a symbolic link is refused by the pin writer, after the profile file has been replaced.
    const target = join(tempDir("antigravity-login-pin-target-"), "pins.json");
    writeFileSync(target, JSON.stringify({ version: 1, profiles: {} }));
    symlinkSync(target, env.pinsPath);
    const error = await rejection(loginAntigravityProfile(options));

    expect(error).toBeInstanceOf(AntigravityLoginError);
    expect(error.message).toBe(`Antigravity Secondary's sign-in WAS updated to ${EXPECTED}, but the pin was NOT written; run antigravity-login again to pin it`);
    expect(readFileSync(profileFile(env.base), "utf8")).toBe(signInJson(EXPECTED));
    expect(JSON.parse(readFileSync(target, "utf8")).profiles).toEqual({});
    expectSettled(agy);
  });
});
