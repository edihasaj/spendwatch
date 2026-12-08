// `spendwatch antigravity-login`: signs one T3 Antigravity profile in again through the official agy, and writes the new
// sign-in to that profile only when it belongs to the expected account.
//
// The sign-in runs in a disposable home. Its login keychain is a stub (antigravity-keychain.ts), so the shared keychain
// that caused the swap is never read or written. agy runs against a disposable gemini directory, not the profile's own,
// so it cannot rewrite the profile file while the sign-in is in progress. The token is read back from that home, checked
// against the expected address, and only then written to the profile's file (0600, atomically) and pinned. A refusal or a
// failure leaves the profile file and its pin as they were; the agy child and the home are always removed.
import { execFileSync, spawn as spawnProcess } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { provisionStubKeychain, releaseStubKeychain, type SecurityRunner } from "./antigravity-keychain";
import { antigravityProfileHome, antigravityProfileName, type AntigravityProfile } from "./antigravity-profiles";
import { profileOwning, readProfilePins, writeProfilePin } from "./antigravity-profile-pins";
import {
  decodeKeyringValue,
  isSignInCallback,
  RpcReplies,
  rpcLine,
  signInAccount,
  signInStartFrom,
  type SignInRedirect,
  type SignInStart,
} from "./antigravity-login-protocol";
import { inspectGeminiCredentialFile } from "./gemini-credential";

/** A failure with a fixed, printable sentence. Anything else is reported as an unknown fault by the caller. */
export class AntigravityLoginError extends Error {}

/** The part of a child process the flow uses. Tests supply a fake; production adapts `child_process`. */
export interface LoginChild {
  stdin: { write(text: string): unknown };
  stdout: NodeJS.ReadableStream;
  kill(signal: NodeJS.Signals): boolean;
  /** Resolves once the child has exited. */
  exited: Promise<number | null>;
}

export interface LoginSeams {
  spawn?: (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => LoginChild;
  /** The text of the stub keychain's item, read with that home as `HOME`; undefined when absent. */
  readKeychain?: (home: string) => string | undefined;
  security?: SecurityRunner;
  platform?: NodeJS.Platform;
  fetch?: typeof fetch;
  openUrl?: (url: string) => void;
  /** Makes the disposable home; defaults to a fresh `mkdtemp` under `/tmp`. */
  scratch?: () => string;
}

export interface AntigravityLoginOptions {
  profile: AntigravityProfile;
  /** The address the new sign-in must belong to. */
  expected: string;
  /** The agy executable. */
  command: string;
  pinsPath: string;
  timeoutMs: number;
  /** Open the sign-in URL with `/usr/bin/open`. */
  open: boolean;
  /** Lines the user types or pastes. A callback URL of this sign-in among them is delivered to agy's own listener. */
  paste?: AsyncIterable<string>;
  signal?: AbortSignal;
  log?: (line: string) => void;
  /** The directory that holds `.t3`; tests point it at a temporary home. */
  base?: string;
  seams?: LoginSeams;
}

export interface LoginResult {
  profile: AntigravityProfile;
  email: string;
  tier?: string;
}

const POLL_MS = 100;
const KEYCHAIN_WAIT_MS = 5_000;
const EXIT_GRACE_MS = 3_000;
const CALLBACK_TIMEOUT_MS = 10_000;

interface Workspace {
  home: string;
  geminiDir: string;
  appData: string;
  capture: string;
  env: NodeJS.ProcessEnv;
}

export async function loginAntigravityProfile(options: AntigravityLoginOptions): Promise<LoginResult> {
  const seams = options.seams ?? {};
  const log = options.log ?? (() => undefined);
  const name = antigravityProfileName(options.profile);
  const profileHome = antigravityProfileHome(options.profile, options.base ?? homedir());
  const profileFile = join(profileHome, "antigravity-oauth-token");
  checkProfileHome(profileHome, profileFile, name);
  const pins = readProfilePins(options.pinsPath);
  if (pins.unreadable) throw new AntigravityLoginError("Antigravity profile pins could not be read");
  const owner = profileOwning(pins.pins, options.expected);
  if (owner && owner !== options.profile) {
    throw new AntigravityLoginError(`${options.expected} is pinned to ${antigravityProfileName(owner)}; ${name} cannot take that account`);
  }

  const scratch = (seams.scratch ?? defaultScratch)();
  let child: LoginChild | undefined;
  try {
    const workspace = prepareWorkspace(scratch, seams);
    const deadline = Date.now() + options.timeoutMs;
    child = (seams.spawn ?? spawnAgy)(options.command, [
      "acp", "--gemini-dir", workspace.geminiDir, "--app-data-dir", "antigravity-acp",
    ], { cwd: workspace.geminiDir, env: workspace.env });
    const replies = new RpcReplies(child.stdout);
    try {
      const tier = await runSignIn(child, replies, workspace, { ...options, log }, deadline);
      const text = await readNewSignIn(workspace, seams.readKeychain ?? readStubKeychain);
      const email = verifiedAccount(text, options.expected, name);
      writeProfileSignIn(profileFile, text);
      try {
        writeProfilePin(options.pinsPath, options.profile, email);
      } catch {
        // The file is already the new sign-in at this point, so the message must say so; a retry then only needs the pin.
        throw new AntigravityLoginError(`${name}'s sign-in WAS updated to ${email}, but the pin was NOT written; run antigravity-login again to pin it`);
      }
      return { profile: options.profile, email, ...(tier ? { tier } : {}) };
    } finally {
      replies.close();
    }
  } finally {
    if (child) await stopChild(child);
    releaseStubKeychain(scratch);
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The profile's home must exist already (T3 creates it) and must not be a link; its sign-in file must not be a link or someone else's. */
function checkProfileHome(profileHome: string, profileFile: string, name: string): void {
  let info;
  try {
    info = lstatSync(profileHome);
  } catch {
    throw new AntigravityLoginError(`${name} has no Antigravity home yet; start its T3 provider once`);
  }
  if (!info.isDirectory() || info.isSymbolicLink()) throw new AntigravityLoginError(`${name}'s Antigravity home is not a directory`);
  assertReplaceable(profileFile, name);
}

/** A symlink or another user's file is never replaced. A file that is only readable by others is replaced by a 0600 one. */
function assertReplaceable(file: string, name: string): void {
  const refusal = inspectGeminiCredentialFile(file);
  if (refusal && refusal !== "not-private") throw new AntigravityLoginError(`${name}'s sign-in file was refused: ${refusal}`);
}

function prepareWorkspace(scratch: string, seams: LoginSeams): Workspace {
  const platform = seams.platform ?? process.platform;
  if (platform !== "darwin") throw new AntigravityLoginError("Antigravity sign-in needs macOS");
  const home = scratch;
  const shimDir = join(scratch, "shim");
  const geminiDir = join(scratch, "gemini");
  const appData = join(geminiDir, "antigravity-acp");
  for (const directory of [join(scratch, "tmp"), shimDir, appData]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!provisionStubKeychain(home, { platform, security: seams.security })) {
    throw new AntigravityLoginError("the disposable keychain could not be created");
  }
  // agy settings: telemetry off, as the usage read sets them.
  writeFileSync(join(appData, "settings.json"), JSON.stringify({ enableTelemetry: false, useG1Credits: false }), { mode: 0o600, flag: "wx" });
  // A stand-in for `open`: it records each URL agy asks to show, and never opens anything itself. The flow opens it.
  const capture = join(scratch, "open-urls.txt");
  writeFileSync(join(shimDir, "open"),
    `#!/bin/sh\nfor argument in "$@"; do printf '%s\\n' "$argument"; done >> '${capture}'\nexit 0\n`, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: join(scratch, "tmp"),
    PATH: `${shimDir}${delimiter}${process.env.PATH || "/usr/bin:/bin"}`,
    GEMINI_HOME: geminiDir,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    DO_NOT_TRACK: "1",
    SSL_CERT_FILE: process.env.SSL_CERT_FILE || "/etc/ssl/cert.pem",
  };
  for (const name of ["USER", "LOGNAME", "LANG", "LC_ALL"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return { home, geminiDir, appData, capture, env };
}

/** Drives the JSON-RPC handshake and returns the tier name agy reports. Pasted callbacks are delivered while it waits. */
async function runSignIn(
  child: LoginChild,
  replies: RpcReplies,
  workspace: Workspace,
  options: AntigravityLoginOptions & { log: (line: string) => void },
  deadline: number,
): Promise<string | undefined> {
  const exitedEarly = child.exited.then(() => {
    throw new AntigravityLoginError("agy stopped before the sign-in finished");
  });
  exitedEarly.catch(() => undefined);
  const step = <T>(work: Promise<T>, message: string) => until(Promise.race([work, exitedEarly]), deadline, options.signal, message);
  // The URL poll and the paste pump run only while this sign-in does. Every exit, success or failure, aborts the poll so
  // its timer cannot keep the process alive until the deadline.
  const stopPolling = new AbortController();
  let stopPasting: () => void = () => undefined;
  try {
    child.stdin.write(rpcLine({ id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } }));
    const initialized = await step(replies.reply(1), "agy did not answer in time");
    if (initialized.error) throw new AntigravityLoginError("agy refused to start the sign-in");

    const finished = replies.reply(2);
    child.stdin.write(rpcLine({ id: 2, method: "authenticate", params: { methodId: "oauth-personal" } }));
    // Whichever comes first: the sign-in URL, or agy answering authenticate. An answer without a URL is never a success
    // to wait out, so an error reply fails at once rather than at the timeout.
    const first = await step(Promise.race([
      pollSignInStart(workspace.capture, deadline, stopPolling.signal).then((start) => ({ start })),
      finished.then((response) => ({ response })),
    ]), "agy did not print a sign-in URL in time");
    if ("response" in first) {
      if (first.response.error) throw new AntigravityLoginError("agy could not finish the sign-in");
      return tierName(first.response.result);
    }
    stopPolling.abort();
    const start = first.start;
    options.log(`Sign in as ${options.expected} in the browser, then wait here:`);
    options.log(start.url);
    if (options.open) {
      try {
        (options.seams?.openUrl ?? openWithSystem)(start.url);
      } catch {
        options.log("The browser did not open; open the URL above by hand.");
      }
    }
    if (options.paste) stopPasting = pumpCallbacks(options.paste, start.redirect, options.seams?.fetch ?? fetch, options.log);
    const response = await step(finished, "the sign-in did not finish in time");
    if (response.error) throw new AntigravityLoginError("agy could not finish the sign-in");
    return tierName(response.result);
  } finally {
    stopPolling.abort();
    stopPasting();
  }
}

/** Waits for the sign-in URL agy wrote through the stand-in `open`. Only complete lines are read, so a half-written URL never counts. */
async function pollSignInStart(capture: string, deadline: number, signal?: AbortSignal): Promise<SignInStart> {
  while (Date.now() < deadline && !signal?.aborted) {
    const start = readSignInStart(capture);
    if (start) return start;
    await sleep(POLL_MS, signal);
  }
  throw new AntigravityLoginError("agy did not print a sign-in URL in time");
}

function readSignInStart(capture: string): SignInStart | undefined {
  let text: string;
  try {
    text = readFileSync(capture, "utf8");
  } catch {
    return undefined;
  }
  // The shim ends every argument with a newline, so the last segment is always unfinished and is dropped.
  for (const line of text.split("\n").slice(0, -1)) {
    const start = signInStartFrom(line.trim());
    if (start) return start;
  }
  return undefined;
}

/** Reads pasted lines and delivers each valid callback to agy's loopback listener. A rejected line is never echoed. */
function pumpCallbacks(
  lines: AsyncIterable<string>,
  redirect: SignInRedirect,
  fetcher: typeof fetch,
  log: (line: string) => void,
): () => void {
  let stopped = false;
  void (async () => {
    for await (const line of lines) {
      if (stopped) return;
      const candidate = line.trim();
      if (!candidate) continue;
      if (!isSignInCallback(candidate, redirect)) {
        log("That line is not this sign-in's callback URL; ignored.");
        continue;
      }
      try {
        await fetcher(candidate, { redirect: "manual", signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS) });
        log("Callback delivered to agy.");
      } catch {
        log("The callback could not be delivered to agy.");
      }
    }
  })().catch(() => undefined);
  return () => {
    stopped = true;
  };
}

function tierName(result: unknown): string | undefined {
  const name = (result as { _meta?: { antigravity?: { tier?: { name?: unknown } } } } | undefined)?._meta?.antigravity?.tier?.name;
  return typeof name === "string" && name.trim() && name.length <= 80 ? name.trim() : undefined;
}

/**
 * The new sign-in. agy saves it to the stub keychain; if that save fails it writes the file instead, so the file is the
 * fallback. Both are read from the disposable home only.
 */
async function readNewSignIn(workspace: Workspace, readKeychain: (home: string) => string | undefined): Promise<string> {
  const limit = Date.now() + KEYCHAIN_WAIT_MS;
  for (;;) {
    const keychain = readKeychain(workspace.home);
    const fromKeychain = keychain ? decodeKeyringValue(keychain) : undefined;
    if (fromKeychain && signInAccount(fromKeychain)) return fromKeychain;
    const fromFile = readOptional(join(workspace.appData, "antigravity-oauth-token"));
    if (fromFile && signInAccount(fromFile)) return fromFile;
    if (Date.now() >= limit) throw new AntigravityLoginError("agy did not save the new sign-in");
    await sleep(POLL_MS);
  }
}

function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** The account the new sign-in names. Only the address is ever returned or printed, and only when it is not the expected one. */
function verifiedAccount(text: string, expected: string, name: string): string {
  const email = signInAccount(text);
  if (!email) throw new AntigravityLoginError("agy returned a sign-in without an account");
  if (email.toLowerCase() !== expected.toLowerCase()) {
    throw new AntigravityLoginError(`agy signed in as ${email}, not ${expected}; ${name} was not changed`);
  }
  return email;
}

/** Writes the verified sign-in through a 0600 temporary file, then renames it over the profile's file. */
function writeProfileSignIn(file: string, text: string): void {
  assertReplaceable(file, "the profile");
  const temp = join(dirname(file), `.antigravity-oauth-token.${process.pid}.new`);
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** Asks agy to exit, then kills it. A child left behind would keep a sign-in listener open. */
async function stopChild(child: LoginChild): Promise<void> {
  child.kill("SIGTERM");
  const exited = await Promise.race([child.exited.then(() => true, () => true), sleep(EXIT_GRACE_MS).then(() => false)]);
  if (!exited) {
    child.kill("SIGKILL");
    await Promise.race([child.exited, sleep(EXIT_GRACE_MS)]);
  }
}

function readStubKeychain(home: string): string | undefined {
  try {
    const output = execFileSync("/usr/bin/security", ["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15_000,
    });
    return output.replace(/\r?\n$/, "");
  } catch {
    return undefined;
  }
}

function openWithSystem(url: string): void {
  execFileSync("/usr/bin/open", [url], { stdio: "ignore", timeout: 10_000 });
}

function spawnAgy(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): LoginChild {
  const child = spawnProcess(command, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "ignore"] });
  // A child that failed to start closes its stdin, and an unhandled write error would otherwise end the CLI.
  child.stdin?.on("error", () => undefined);
  return {
    stdin: child.stdin!,
    stdout: child.stdout!,
    kill: (signal) => child.kill(signal),
    exited: new Promise((resolve) => {
      child.once("exit", (code) => resolve(code));
      child.once("error", () => resolve(null));
    }),
  };
}

function defaultScratch(): string {
  return mkdtempSync("/tmp/spendwatch-agy-login-");
}

/** Resolves after `ms`, or at once when `signal` aborts. The timer is always cleared, so nothing outlives the caller. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    if (signal?.aborted) finish();
    else signal?.addEventListener("abort", finish, { once: true });
  });
}

/** Settles with `work`, or fails with `message` at the deadline or when the caller aborts. */
function until<T>(work: Promise<T>, deadline: number, signal: AbortSignal | undefined, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (action: () => void) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      action();
    };
    const onAbort = () => finish(() => reject(new AntigravityLoginError("Sign-in cancelled")));
    timer = setTimeout(() => finish(() => reject(new AntigravityLoginError(message))), Math.max(0, deadline - Date.now()));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    work.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}
