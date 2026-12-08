// `spendwatch antigravity-login --profile primary|secondary`: signs a T3 Antigravity profile in again.
//
// The command owns the terminal side only: argument parsing, the expected account (the profile's pin unless --expect
// names another), Ctrl-C, and the exit code. The sign-in itself is in antigravity-login.ts.
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { findAntigravityCommand } from "./antigravity-capacity";
import { AntigravityLoginError, loginAntigravityProfile, type LoginSeams } from "./antigravity-login";
import { antigravityProfileName, isAntigravityProfile, type AntigravityProfile } from "./antigravity-profiles";
import { defaultPinsPath, readProfilePins } from "./antigravity-profile-pins";
import { runtimeSignInAccount } from "./antigravity-runtime-account";
import { isAccountEmail } from "./gemini-credential";
import { antigravityProfileHome } from "./antigravity-profiles";

const DEFAULT_TIMEOUT_SEC = 300;
/** Ctrl-C and the two signals a terminal or a closing session sends. Each one cancels the sign-in the same way. */
const CANCEL_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export function antigravityLoginHelp(): string {
  return `spendwatch antigravity-login --profile primary|secondary [options]

Signs one T3 Antigravity profile in again through the official agy. The new sign-in is written to that
profile only when it belongs to the expected account, and the profile is then pinned to that account.
The shared login keychain is never read or written.

  --profile NAME   primary or secondary (required)
  --expect EMAIL   the account the sign-in must be (default: the account pinned to the profile)
  --no-open        print the sign-in URL instead of opening a browser
  --timeout SEC    seconds to wait for the sign-in, 10 to 3600 (default ${DEFAULT_TIMEOUT_SEC})

Sign in as the expected account. If the browser cannot reach the local callback, copy the whole
http://localhost callback URL from its address bar and paste it into this terminal.`;
}

class UsageError extends Error {}

export interface AntigravityLoginArgs {
  profile: AntigravityProfile;
  expect?: string;
  open: boolean;
  timeoutSec: number;
}

export function parseAntigravityLoginArgs(argv: string[]): AntigravityLoginArgs | "help" {
  let profile: AntigravityProfile | undefined;
  let expect: string | undefined;
  let open = true;
  let timeoutSec = DEFAULT_TIMEOUT_SEC;
  const rest = [...argv];
  while (rest.length) {
    const arg = rest.shift()!;
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--profile") {
      const value = rest.shift();
      if (!isAntigravityProfile(value)) throw new UsageError("--profile must be primary or secondary");
      profile = value;
    } else if (arg === "--expect") {
      const value = rest.shift();
      if (!value || !isAccountEmail(value)) throw new UsageError("--expect requires an email address");
      expect = value;
    } else if (arg === "--no-open") {
      open = false;
    } else if (arg === "--timeout") {
      const value = Number(rest.shift());
      if (!Number.isInteger(value) || value < 10 || value > 3600) throw new UsageError("--timeout must be 10 to 3600 seconds");
      timeoutSec = value;
    } else {
      throw new UsageError(`unknown option ${arg}`);
    }
  }
  if (!profile) throw new UsageError("--profile primary or secondary is required");
  return { profile, expect, open, timeoutSec };
}

export interface AntigravityLoginIO {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** Test-only: the pin file, the agy executable, the T3 base directory and every external seam. */
  pinsPath?: string;
  command?: string;
  base?: string;
  seams?: LoginSeams;
  /** Test-only: callback lines. Production reads the terminal. */
  paste?: AsyncIterable<string>;
}

/** Returns the exit code, or undefined when argv is not this command. */
export async function runAntigravityLoginCommand(argv: string[], io: AntigravityLoginIO = {}): Promise<number | undefined> {
  if (argv[0] !== "antigravity-login") return undefined;
  const out = io.stdout ?? ((text: string) => process.stdout.write(text));
  const err = io.stderr ?? ((text: string) => process.stderr.write(text));
  let args: AntigravityLoginArgs | "help";
  try {
    args = parseAntigravityLoginArgs(argv.slice(1));
  } catch (error) {
    err(`${error instanceof Error ? error.message : "invalid arguments"}\n\n${antigravityLoginHelp()}\n`);
    return 2;
  }
  if (args === "help") {
    out(`${antigravityLoginHelp()}\n`);
    return 0;
  }
  const name = antigravityProfileName(args.profile);
  const pinsPath = io.pinsPath ?? defaultPinsPath();
  const pins = readProfilePins(pinsPath);
  if (pins.unreadable) {
    err("Antigravity profile pins could not be read; fix or remove the pin file.\n");
    return 1;
  }
  const expected = args.expect ?? pins.pins[args.profile];
  if (!expected) {
    err(`No account is pinned to ${name} yet; pass --expect <email> with the account to sign in as.\n`);
    return 2;
  }
  const command = io.command ?? findAntigravityCommand();
  if (!command) {
    err("Antigravity CLI (agy) was not found; start a T3 Antigravity provider once, or install agy.\n");
    return 1;
  }

  const controller = new AbortController();
  const interrupt = () => controller.abort();
  for (const signal of CANCEL_SIGNALS) process.once(signal, interrupt);
  const terminal = io.paste ? undefined : createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    const result = await loginAntigravityProfile({
      profile: args.profile,
      expected,
      command,
      pinsPath,
      timeoutMs: args.timeoutSec * 1000,
      open: args.open,
      paste: io.paste ?? terminal,
      signal: controller.signal,
      log: (line) => out(`${line}\n`),
      base: io.base,
      seams: io.seams,
    });
    const tier = result.tier ? ` (${result.tier})` : "";
    out(`Signed in ${name} as ${result.email}${tier}. The profile's sign-in is updated and pinned to that account.\n`);
    // Sessions T3 already started keep the account they authenticated as, and a new start reads the shared keychain
    // again. Say so when a recent session still runs as another account, rather than let the banner be a surprise.
    const running = runtimeSignInAccount(antigravityProfileHome(args.profile, io.base ?? homedir()));
    if (running && running.toLowerCase() !== result.email.toLowerCase()) {
      out(`Note: T3's running Antigravity sessions still authenticate as ${running}. Spendwatch will report that until they end.\n`);
    }
    return 0;
  } catch (error) {
    if (controller.signal.aborted) {
      err("Sign-in cancelled; the profile was not changed.\n");
      return 130;
    }
    err(error instanceof AntigravityLoginError ? `${error.message}\n` : "Antigravity sign-in failed; the profile was not changed.\n");
    return 1;
  } finally {
    for (const signal of CANCEL_SIGNALS) process.off(signal, interrupt);
    terminal?.close();
  }
}
