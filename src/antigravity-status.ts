// `spendwatch antigravity-status [--json]`: the sign-in problems of the T3 Antigravity profiles, as
// `authentication-required` records. A profile is reported when it is signed in as another account (or as the account
// another profile is pinned to), or when it is pinned but has no readable sign-in. Collectors run this command and
// publish each record beside their quota rows, stamped with their own device.
//
// It reads sign-in files and pins only. It never contacts Google, never reads the login keychain, and never prints
// a token. Pins are created by the same first-sighting rule the quota read uses (reviewProfileSignIns).
import { homedir } from "node:os";
import {
  ANTIGRAVITY_PROFILES,
  antigravityProfileHome,
  antigravityProfileName,
  type AntigravityProfile,
} from "./antigravity-profiles";
import {
  authenticationRecord,
  defaultPinsPath,
  profileSwapMessage,
  readProfilePins,
  reviewProfileSignIns,
  type AuthenticationRecord,
} from "./antigravity-profile-pins";
import { antigravityAccountEmail } from "./gemini-credential";

export class AntigravityStatusError extends Error {}

export interface AntigravityStatusOptions {
  /** Test seam: the directory the profiles' T3 homes live under. Production uses the user's home. */
  base?: string;
  /** Test seam: the pin file. Production uses `defaultPinsPath()`. */
  pinsPath?: string;
}

export interface AntigravityStatus {
  /** One record per profile with a problem, in profile order. A profile with no problem has no record. */
  records: AuthenticationRecord[];
  /** One fixed-phrase line per record, for a person reading the terminal. */
  lines: string[];
  /** Fixed sentences for internal faults that left a profile unjudged, such as a pin that could not be written. */
  problems: string[];
}

/** A pinned profile whose sign-in file is missing or unreadable. The account is the pin; there is no `signedInAs`. */
export function signedOutRecord(profile: AntigravityProfile, account: string): AuthenticationRecord {
  return { kind: "authentication-required", provider: "gemini", account, profile };
}

/** Judges every T3 Antigravity profile. Throws only when the pin file cannot be read, so nothing can be judged. */
export function antigravityStatus(options: AntigravityStatusOptions = {}): AntigravityStatus {
  const pinsPath = options.pinsPath ?? defaultPinsPath();
  if (readProfilePins(pinsPath).unreadable) {
    throw new AntigravityStatusError("Antigravity profile pins could not be read; fix or remove the pin file.");
  }
  const base = options.base ?? homedir();
  const homeOf = (profile: AntigravityProfile) => antigravityProfileHome(profile, base);
  const review = reviewProfileSignIns(ANTIGRAVITY_PROFILES.map(homeOf), pinsPath);
  // Re-read after the review, so a profile pinned just now by its first sighting is judged against that pin.
  const pins = readProfilePins(pinsPath).pins;
  const records: AuthenticationRecord[] = [];
  const lines: string[] = [];
  for (const profile of ANTIGRAVITY_PROFILES) {
    const swap = review.swaps.find((item) => item.profile === profile);
    if (swap) {
      records.push(authenticationRecord(swap));
      lines.push(profileSwapMessage(swap));
      continue;
    }
    const account = pins[profile];
    if (account && !antigravityAccountEmail(homeOf(profile))) {
      records.push(signedOutRecord(profile, account));
      lines.push(`${antigravityProfileName(profile)} is pinned to ${account} but has no readable sign-in`);
    }
  }
  return { records, lines, problems: review.problems };
}
