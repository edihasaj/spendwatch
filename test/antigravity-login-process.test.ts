// `spendwatch antigravity-login` as a real process, against a fake agy script on PATH. The in-process tests cannot see a
// timer that outlives the sign-in, so these check that the process exits promptly after an early refusal, and that a
// terminating signal cancels the sign-in with the same exit code as Ctrl-C.
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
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
require("node:fs").writeFileSync(require("node:path").join(require("node:path").dirname(process.argv[1] ?? ""), "ready"), "");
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
  const agyDir = fakeAgy(mode);
  const env = {
    HOME: base,
    USERPROFILE: base,
    PATH: `${agyDir}:/usr/bin:/bin`,
    SPENDWATCH_ANTIGRAVITY_PINS: pinsPath,
  };
  const args = ["antigravity-login", "--profile", "secondary", "--expect", EXPECTED, "--no-open", "--timeout", "10"];
  const spawn = () => Bun.spawn([process.execPath, join(ROOT, "src", "cli.ts"), ...args], {
    cwd: ROOT, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  return { file, pinsPath, spawn, ready: join(agyDir, "ready") };
}

// The command itself refuses to run anywhere but on macOS.
describe.skipIf(process.platform !== "darwin")("antigravity-login as a process", () => {
  test("an early refusal from agy ends the command at once, not at the timeout", async () => {
    const { file, pinsPath, spawn } = harness("refuse");
    const child = spawn();
    const code = await child.exited;
    // The outcome, not a stopwatch, shows that the refusal ended the command: a timeout would print its own message.
    expect(code).toBe(1);
    const stderr = await new Response(child.stderr).text();
    expect(stderr).toContain("agy could not finish the sign-in");
    expect(stderr).not.toContain("did not finish in time");
    expect(await Bun.file(file).text()).toBe(signInJson(EXPECTED, "PROFILE-OLD-ACCESS-0002"));
    expect(await Bun.file(pinsPath).exists()).toBe(false);
  }, 30_000);

  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    test(`${signal} cancels a waiting sign-in with the same exit code as Ctrl-C`, async () => {
      const { file, spawn, ready } = harness("silent");
      const child = spawn();
      // Wait until the fake agy has started and is listening, not a fixed delay.
      for (const deadline = Date.now() + 10_000; !existsSync(ready) && Date.now() < deadline;) await Bun.sleep(5);
      expect(existsSync(ready)).toBe(true);
      child.kill(signal);
      expect(await child.exited).toBe(130);
      expect(await new Response(child.stderr).text()).toContain("Sign-in cancelled; the profile was not changed.");
      expect(await Bun.file(file).text()).toBe(signInJson(EXPECTED, "PROFILE-OLD-ACCESS-0002"));
    }, 30_000);
  }
});
