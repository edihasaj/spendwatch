// The terminal side of `spendwatch antigravity-login`: arguments, which account is expected, exit codes and Ctrl-C.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { antigravityLoginHelp, parseAntigravityLoginArgs, runAntigravityLoginCommand, type AntigravityLoginIO } from "../src/antigravity-login-cli";
import { antigravityProfileHome } from "../src/antigravity-profiles";
import { tempDir } from "./tmp";
import { REDIRECT_PORT, fakeAgy, signInJson } from "./antigravity-login-fake";

const EXPECTED = "edi@joinfella.com";

function harness(options: { email?: string; mode?: "direct" | "silent"; paste?: AsyncIterable<string>; pins?: object | "unreadable" } = {}) {
  const base = tempDir("antigravity-cli-base-");
  mkdirSync(antigravityProfileHome("secondary", base), { recursive: true });
  const pinsPath = join(tempDir("antigravity-cli-pins-"), "antigravity-profiles.json");
  if (options.pins === "unreadable") writeFileSync(pinsPath, "{broken");
  else if (options.pins) writeFileSync(pinsPath, JSON.stringify({ version: 1, profiles: options.pins }));
  const scratch = () => {
    const directory = join(tempDir("antigravity-cli-scratch-"), "run");
    mkdirSync(directory, { mode: 0o700 });
    return directory;
  };
  const agy = fakeAgy({ email: options.email ?? EXPECTED, mode: options.mode ?? "direct" }, scratch);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: AntigravityLoginIO = {
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    pinsPath,
    command: "/unused/agy",
    base,
    seams: agy.seams,
    paste: options.paste ?? (async function* () { /* nothing typed */ })(),
  };
  return { io, agy, base, pinsPath, stdout, stderr };
}

describe("antigravity-login arguments", () => {
  test("requires a profile and rejects unknown ones and unknown options", () => {
    expect(() => parseAntigravityLoginArgs([])).toThrow("--profile primary or secondary is required");
    expect(() => parseAntigravityLoginArgs(["--profile", "tertiary"])).toThrow("--profile must be primary or secondary");
    expect(() => parseAntigravityLoginArgs(["--profile", "primary", "--force"])).toThrow("unknown option --force");
  });

  test("validates the expected address and the timeout", () => {
    expect(() => parseAntigravityLoginArgs(["--profile", "primary", "--expect", "nope"])).toThrow("--expect requires an email address");
    expect(() => parseAntigravityLoginArgs(["--profile", "primary", "--timeout", "5"])).toThrow("--timeout must be 10 to 3600 seconds");
    expect(() => parseAntigravityLoginArgs(["--profile", "primary", "--timeout", "soon"])).toThrow("--timeout must be 10 to 3600 seconds");
  });

  test("defaults to opening the browser and waiting five minutes", () => {
    expect(parseAntigravityLoginArgs(["--profile", "secondary"])).toEqual({ profile: "secondary", expect: undefined, open: true, timeoutSec: 300 });
    expect(parseAntigravityLoginArgs(["--profile", "secondary", "--expect", EXPECTED, "--no-open", "--timeout", "60"])).toEqual({
      profile: "secondary", expect: EXPECTED, open: false, timeoutSec: 60,
    });
    expect(parseAntigravityLoginArgs(["--help"])).toBe("help");
  });

  test("ignores every command but its own", async () => {
    expect(await runAntigravityLoginCommand(["report"])).toBeUndefined();
  });

  test("the help names the command, its options and the paste fallback", () => {
    const help = antigravityLoginHelp();
    expect(help).toContain("spendwatch antigravity-login --profile primary|secondary");
    expect(help).toContain("--no-open");
    expect(help).toContain("http://localhost callback URL");
  });
});

describe("antigravity-login command", () => {
  test("a usage error prints the help and exits 2", async () => {
    const { io, stderr } = harness();
    expect(await runAntigravityLoginCommand(["antigravity-login"], io)).toBe(2);
    expect(stderr.join("")).toContain("--profile primary or secondary is required");
    expect(stderr.join("")).toContain("spendwatch antigravity-login --profile primary|secondary");
  });

  test("--help prints the help and exits 0", async () => {
    const { io, stdout } = harness();
    expect(await runAntigravityLoginCommand(["antigravity-login", "--help"], io)).toBe(0);
    expect(stdout.join("")).toContain("--timeout SEC");
  });

  test("without --expect it uses the account pinned to the profile", async () => {
    const { io, stdout, stderr, pinsPath } = harness({ pins: { secondary: EXPECTED } });
    expect(await runAntigravityLoginCommand(["antigravity-login", "--profile", "secondary", "--no-open"], io)).toBe(0);
    expect(stdout.join("")).toContain(`Signed in Antigravity Secondary as ${EXPECTED} (Google AI Ultra).`);
    expect(stderr).toEqual([]);
    expect(JSON.parse(readFileSync(pinsPath, "utf8")).profiles).toEqual({ secondary: EXPECTED });
  });

  test("with no pin and no --expect it stops before starting agy", async () => {
    const { io, agy, stderr } = harness();
    expect(await runAntigravityLoginCommand(["antigravity-login", "--profile", "secondary"], io)).toBe(2);
    expect(stderr.join("")).toContain("No account is pinned to Antigravity Secondary yet; pass --expect <email>");
    expect(agy.children).toHaveLength(0);
  });

  test("an unreadable pin file stops the command rather than guessing the account", async () => {
    const { io, agy, stderr } = harness({ pins: "unreadable" });
    expect(await runAntigravityLoginCommand(["antigravity-login", "--profile", "secondary", "--expect", EXPECTED], io)).toBe(1);
    expect(stderr.join("")).toContain("Antigravity profile pins could not be read");
    expect(agy.children).toHaveLength(0);
  });

  test("a sign-in as another account exits 1 with the refusal, and the profile is not changed", async () => {
    const { io, base, stderr, pinsPath } = harness({ email: "someone@else.example" });
    const file = join(antigravityProfileHome("secondary", base), "antigravity-oauth-token");
    writeFileSync(file, signInJson(EXPECTED, "PROFILE-OLD-ACCESS"), { mode: 0o600 });
    expect(await runAntigravityLoginCommand(["antigravity-login", "--profile", "secondary", "--expect", EXPECTED], io)).toBe(1);
    expect(stderr.join("")).toContain(`agy signed in as someone@else.example, not ${EXPECTED}; Antigravity Secondary was not changed`);
    expect(readFileSync(file, "utf8")).toBe(signInJson(EXPECTED, "PROFILE-OLD-ACCESS"));
    expect(JSON.stringify(stderr)).not.toContain("PROFILE-OLD-ACCESS");
    expect(() => readFileSync(pinsPath, "utf8")).toThrow();
  });

  test("Ctrl-C cancels the sign-in with exit 130 and leaves the profile alone", async () => {
    const { io, agy, stderr } = harness({ mode: "silent" });
    const running = runAntigravityLoginCommand(["antigravity-login", "--profile", "secondary", "--expect", EXPECTED, "--no-open", "--timeout", "30"], io);
    // Wait for the event that the sign-in is actually waiting (agy spawned and
    // listening), not for a fixed delay that load can overrun.
    for (const deadline = Date.now() + 10_000; agy.children.length === 0 && Date.now() < deadline;) await Bun.sleep(5);
    expect(agy.children).toHaveLength(1);
    process.emit("SIGINT");
    const code = await running;
    expect(code).toBe(130);
    expect(stderr.join("")).toContain("Sign-in cancelled; the profile was not changed.");
    expect(agy.children[0]!.signals).toContain("SIGTERM");
    expect(process.listenerCount("SIGINT")).toBe(0);
  });

  test("a pasted line that is the callback is delivered, and the command still completes", async () => {
    async function* lines() {
      yield `http://localhost:${REDIRECT_PORT}/auth/callback?code=CODE-SYNTHETIC-0002&state=wrong`;
    }
    const { io, agy, stdout } = harness({ mode: "direct", paste: lines() });
    expect(await runAntigravityLoginCommand(["antigravity-login", "--profile", "secondary", "--expect", EXPECTED, "--no-open"], io)).toBe(0);
    expect(agy.fetched).toEqual([]);
    expect(stdout.join("")).toContain("Signed in Antigravity Secondary");
  });
});

describe("antigravity-login: cancellation and the running account", () => {
  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    test(`${signal} cancels the sign-in with exit 130, like Ctrl-C, and leaves no listener behind`, async () => {
      const { io, agy, stderr } = harness({ mode: "silent" });
      const running = runAntigravityLoginCommand(["antigravity-login", "--profile", "secondary", "--expect", EXPECTED, "--no-open", "--timeout", "30"], io);
      for (const deadline = Date.now() + 10_000; agy.children.length === 0 && Date.now() < deadline;) await Bun.sleep(5);
      expect(agy.children).toHaveLength(1);
      process.emit(signal);
      const code = await running;
      expect(code).toBe(130);
      expect(stderr.join("")).toContain("Sign-in cancelled; the profile was not changed.");
      expect(agy.children[0]!.signals).toContain("SIGTERM");
      expect(process.listenerCount(signal)).toBe(0);
    });
  }

  test("after a sign-in as the expected account, a recent session still running as another account is named", async () => {
    const { io, base, stdout } = harness({ mode: "direct" });
    const log = join(antigravityProfileHome("secondary", base), "log");
    mkdirSync(log, { recursive: true });
    writeFileSync(join(log, "acp-server-1.log"), "server_oauth.go:226] OAuth: authenticated successfully as someone@else.example\n");
    expect(await runAntigravityLoginCommand(["antigravity-login", "--profile", "secondary", "--expect", EXPECTED, "--no-open"], io)).toBe(0);
    expect(stdout.join("")).toContain("Note: T3's running Antigravity sessions still authenticate as someone@else.example.");
  });
});
