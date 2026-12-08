// Which Google account each T3 Antigravity profile should be signed in as, and the check that catches a profile
// whose sign-in has been swapped for another account.
//
// `agy` reads one login-keychain item shared by every profile before it reads the profile's own sign-in file, so a
// refresh in one profile can write another account's token into the other profile's file. The Secondary profile was
// rewritten to the Primary account this way. Spendwatch keys accounts by email, so the swapped profile merged into the
// other account without a word. Here each profile is pinned to the account it was first seen with, and a profile whose
// sign-in no longer matches its pin is held back from the merge and reported. Pins hold addresses only, never a token.
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  ANTIGRAVITY_PROFILES,
  antigravityProfileName,
  isAntigravityProfile,
  t3AntigravityProfileOf,
  type AntigravityProfile,
} from "./antigravity-profiles";
import { runtimeSignInAccount } from "./antigravity-runtime-account";
import { antigravityAccountEmail, isAccountEmail } from "./gemini-credential";

export type ProfilePins = Partial<Record<AntigravityProfile, string>>;

export interface PinState {
  pins: ProfilePins;
  /** The file exists but is not a pin file this version understands. Nothing is judged or written against it. */
  unreadable: boolean;
}

/** `SPENDWATCH_ANTIGRAVITY_PINS` overrides the location; tests use it so they never touch the real state directory. */
export function defaultPinsPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return env.SPENDWATCH_ANTIGRAVITY_PINS || join(home, ".local", "state", "spendwatch", "antigravity-profiles.json");
}

const FILE_VERSION = 1;
const UNREADABLE: PinState = { pins: {}, unreadable: true };

/** Reads the pins. A missing file is an empty set, not an error: nothing has been pinned yet. */
export function readProfilePins(path: string): PinState {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? { pins: {}, unreadable: false } : UNREADABLE;
  }
  let profiles: unknown;
  try {
    profiles = (JSON.parse(text) as { profiles?: unknown } | null)?.profiles;
  } catch {
    return UNREADABLE;
  }
  if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) return UNREADABLE;
  const pins: ProfilePins = {};
  const seen = new Set<string>();
  for (const [profile, email] of Object.entries(profiles)) {
    if (!isAntigravityProfile(profile) || typeof email !== "string" || !isAccountEmail(email)) return UNREADABLE;
    // One account belongs to one profile. A file that says otherwise cannot be trusted to judge anything.
    if (seen.has(email.toLowerCase())) return UNREADABLE;
    seen.add(email.toLowerCase());
    pins[profile] = email;
  }
  return { pins, unreadable: false };
}

/** The profile a pinned account belongs to, compared without regard to case. */
export function profileOwning(pins: ProfilePins, email: string): AntigravityProfile | undefined {
  return ANTIGRAVITY_PROFILES.find((profile) => pins[profile]?.toLowerCase() === email.toLowerCase());
}

/**
 * Pins `email` to `profile` and writes the file atomically: a temporary file made `0600` with `O_EXCL`, then a rename.
 * Refuses to move an account that another profile already holds, and refuses to replace a symbolic link.
 */
export function writeProfilePin(path: string, profile: AntigravityProfile, email: string): void {
  const current = readProfilePins(path);
  if (current.unreadable) throw new Error("Antigravity profile pins are unreadable");
  const owner = profileOwning(current.pins, email);
  if (owner && owner !== profile) throw new Error(`${email} is already pinned to ${antigravityProfileName(owner)}`);
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error("Antigravity profile pins are a symbolic link");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const next: ProfilePins = { ...current.pins, [profile]: email };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  const temp = `${path}.${process.pid}.new`;
  try {
    writeFileSync(temp, `${JSON.stringify({ version: FILE_VERSION, profiles: next }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * What a profile's observed sign-in means.
 *
 * - `matches`: the profile's own pin, and no other profile's.
 * - `unpinned`: nothing pins this profile or this account yet, so this sighting becomes the pin.
 * - `swapped`: the account is another profile's, or differs from this profile's pin.
 */
export type ProfileSignIn =
  | { kind: "matches" }
  | { kind: "unpinned" }
  | { kind: "swapped"; expected?: string; owner?: AntigravityProfile };

export function judgeProfileSignIn(profile: AntigravityProfile, observed: string, pins: ProfilePins): ProfileSignIn {
  const owner = profileOwning(pins, observed);
  const expected = pins[profile];
  if (owner && owner !== profile) return { kind: "swapped", expected, owner };
  if (!expected) return { kind: "unpinned" };
  if (expected.toLowerCase() !== observed.toLowerCase()) return { kind: "swapped", expected };
  return { kind: "matches" };
}

/**
 * A profile whose sign-in is not the account it is pinned to. `observed` is the account the profile is in: the one its
 * sign-in file names, or, with `via: "runtime"`, the one T3's running sessions authenticate as while the file still names
 * the pin. A runtime swap holds nothing back, because the file itself is correct.
 */
export interface ProfileSwap {
  profile: AntigravityProfile;
  observed: string;
  expected?: string;
  owner?: AntigravityProfile;
  via?: "runtime";
}

export interface ProfileReview {
  /** The homes to scan: every home except the swapped profiles, which must not merge into another account. */
  homes: string[];
  swaps: ProfileSwap[];
  /** Fixed sentences only; never a path or a token. */
  problems: string[];
}

export interface ReviewOptions {
  /** The clock the runtime log window is measured against. */
  nowMs?: number;
  /** Test seam: the account a profile home's running sessions authenticate as. Production reads its newest acp-server log. */
  runtimeAccount?: (home: string, nowMs: number) => string | undefined;
}

/**
 * Judges every T3 Antigravity home before the scan. Profiles are judged in their fixed order, so when both are
 * unpinned the Primary profile claims an account first and a Secondary profile that shows the same account is
 * judged a swap, not pinned. A profile with no readable sign-in is left to the scan, which reports it as before.
 *
 * After the file is judged, the account its running sessions authenticate as is judged the same way. A profile whose
 * file matches its pin but whose sessions run as another account is a `runtime` swap; its file is still read.
 */
export function reviewProfileSignIns(homes: string[], pinsPath: string, options: ReviewOptions = {}): ProfileReview {
  const state = readProfilePins(pinsPath);
  if (state.unreadable) {
    return { homes, swaps: [], problems: ["Antigravity profile pins could not be read, so profile sign-ins were not checked"] };
  }
  const nowMs = options.nowMs ?? Date.now();
  const runtimeAccount = options.runtimeAccount ?? ((home: string, at: number) => runtimeSignInAccount(home, at));
  const pins: ProfilePins = { ...state.pins };
  const swaps: ProfileSwap[] = [];
  const problems: string[] = [];
  const held = new Set<string>();
  const ordered = ANTIGRAVITY_PROFILES.flatMap((profile) => homes.filter((home) => t3AntigravityProfileOf(home) === profile));
  for (const home of ordered) {
    const profile = t3AntigravityProfileOf(home);
    const observed = profile ? antigravityAccountEmail(home) : undefined;
    if (!profile || !observed) continue;
    const verdict = judgeProfileSignIn(profile, observed, pins);
    if (verdict.kind === "swapped") {
      held.add(home);
      swaps.push({ profile, observed, expected: verdict.expected, owner: verdict.owner });
      continue;
    }
    if (verdict.kind === "unpinned") {
      try {
        writeProfilePin(pinsPath, profile, observed);
        pins[profile] = observed;
      } catch {
        problems.push(`${antigravityProfileName(profile)} sign-in could not be pinned`);
      }
    }
    const running = runtimeAccount(home, nowMs);
    if (!running) continue;
    const runtime = judgeProfileSignIn(profile, running, pins);
    if (runtime.kind === "swapped") {
      swaps.push({ profile, observed: running, expected: runtime.expected, owner: runtime.owner, via: "runtime" });
    }
  }
  return { homes: homes.filter((home) => !held.has(home)), swaps, problems };
}

/**
 * The one line a swap is reported with, in the wording the card and the banner share. Every part is a fixed phrase or
 * an address the pin file already validated.
 */
export function profileSwapMessage(swap: ProfileSwap): string {
  const name = antigravityProfileName(swap.profile);
  const expected = swap.expected ? `, expected ${swap.expected}` : "";
  const owner = swap.owner ? `; that account is pinned to ${antigravityProfileName(swap.owner)}` : "";
  return `${name}: T3 is running as ${swap.observed}${expected}${owner} — sign in again`;
}

/**
 * The sanitized `authentication-required` record a swap produces, in the shape the dashboard already reads.
 * `device` is left off by `antigravity-status`: the collector that publishes the record stamps it.
 */
export interface AuthenticationRecord {
  kind: "authentication-required";
  provider: "gemini";
  device?: string;
  account?: string;
  profile: AntigravityProfile;
  signedInAs?: string;
}

export function authenticationRecord(swap: ProfileSwap, device?: string): AuthenticationRecord {
  return {
    kind: "authentication-required",
    provider: "gemini",
    ...(device ? { device } : {}),
    ...(swap.expected ? { account: swap.expected } : {}),
    profile: swap.profile,
    signedInAs: swap.observed,
  };
}
