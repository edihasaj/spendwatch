// `spendwatch antigravity-login` as a real process, against a fake agy script on PATH. The in-process tests cannot see a
// timer that outlives the sign-in, so these check that the process exits promptly after an early refusal, and that a
// terminating signal cancels the sign-in with the same exit code as Ctrl-C.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { antigravityProfileHome } from "../src/antigravity-profiles";
import { tempDir } from "./tmp";
import { signInJson } from "./antigravity-login-fake";

const ROOT = join(import.meta.dir, "..");
const EXPECTED = "edi@joinfella.com";
const SIGN_IN = "https://accounts.google.com/o/oauth2/v2/auth?client_id=synthetic&response_type=code"
  + "&redirect_uri=http%3A%2F%2Flocalhost%3A51234%2Fauth%2Fcallback&state=state-synthetic-0001";

/**
 * A stand-in for agy: it answers initialize, asks the flow's `open` shim for the sign-in URL on authenticate, and then
 * either refuses at once (`refuse`) or never answers (`silent`). It stays alive until the flow stops it, as agy does.
 */
function fakeAgy(mode: "refuse" | "silent"): string {
  const directory = tempDir("antigravity-login-process-agy-");
  const script = join(directory, "agy");
  writeFileSync(script, `#!${process.execPath}
const { execFileSync } = require("node:child_process");
const reply = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
let buffered = "";
process.stdin.on("data", (chunk) => {
  buffered += chunk.toString();
  let index;
  while ((index = buffered.indexOf("\\n")) >= 0) {
    const message = JSON.parse(buffered.slice(0, index));
    buffered = buffered.slice(index + 1);
    if (message.method === "initialize") reply({ id: 1, result: { protocolVersion: 1 } });
    if (message.method === "authenticate") {
      execFileSync("open", [${JSON.stringify(SIGN_IN)}]);
      if (${JSON.stringify(mode)} === "refuse") reply({ id: 2, error: { code: -32000, message: "refused" } });
    }
  }
});
setInterval(() => {}, 1000);
`);
  chmodSync(script, 0o700);
  return directory;
}

function harness(mode: "refuse" | "silent") {
  const base = tempDir("antigravity-login-process-base-");
  const home = antigravityProfileHome("secondary", base);
  mkdirSync(home, { recursive: true });
  const file = join(home, "antigravity-oauth-token");
  writeFileSync(file, signInJson(EXPECTED, "PROFILE-OLD-ACCESS-0002"), { mode: 0o600 });
  const pinsPath = join(tempDir("antigravity-login-process-pins-"), "pins.json");
  const env = {
    HOME: base,
    USERPROFILE: base,
    PATH: `${fakeAgy(mode)}:/usr/bin:/bin`,
    SPENDWATCH_ANTIGRAVITY_PINS: pinsPath,
  };
  const args = ["antigravity-login", "--profile", "secondary", "--expect", EXPECTED, "--no-open", "--timeout", "10"];
  const spawn = () => Bun.spawn([process.execPath, join(ROOT, "src", "cli.ts"), ...args], {
    cwd: ROOT, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  return { file, pinsPath, spawn };
}

describe("antigravity-login as a process", () => {
  test("an early refusal from agy ends the command at once, not at the timeout", async () => {
    const { file, pinsPath, spawn } = harness("refuse");
    const started = Date.now();
    const child = spawn();
    const code = await child.exited;
    const elapsed = Date.now() - started;

    expect(code).toBe(1);
    expect(elapsed).toBeLessThan(8_000);
    expect(await new Response(child.stderr).text()).toContain("agy could not finish the sign-in");
    expect(await Bun.file(file).text()).toBe(signInJson(EXPECTED, "PROFILE-OLD-ACCESS-0002"));
    expect(await Bun.file(pinsPath).exists()).toBe(false);
  }, 30_000);

  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    test(`${signal} cancels a waiting sign-in with the same exit code as Ctrl-C`, async () => {
      const { file, spawn } = harness("silent");
      const child = spawn();
      await Bun.sleep(1_500);
      child.kill(signal);
      expect(await child.exited).toBe(130);
      expect(await new Response(child.stderr).text()).toContain("Sign-in cancelled; the profile was not changed.");
      expect(await Bun.file(file).text()).toBe(signInJson(EXPECTED, "PROFILE-OLD-ACCESS-0002"));
    }, 30_000);
  }
});
