// The account pins behind the Antigravity profile check. The failure these guard against: agy writes one profile's
// sign-in into the other profile's file, and Spendwatch then merges the two profiles into one account. A first run
// must never read as a swap, and a real swap must never merge.
import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  authenticationRecord,
  defaultPinsPath,
  judgeProfileSignIn,
  profileSwapMessage,
  readProfilePins,
  reviewProfileSignIns,
  writeProfilePin,
  type ProfilePins,
} from "../src/antigravity-profile-pins";
import { antigravityProfileHome, type AntigravityProfile } from "../src/antigravity-profiles";
import { tempDir } from "./tmp";
import { signInJson } from "./antigravity-login-fake";

const GMAIL = "edihasaj@gmail.com";
const JOIN = "edi@joinfella.com";

/** A T3 profile home with the given account signed in (or no sign-in at all when `email` is undefined). */
function profileWith(base: string, profile: AntigravityProfile, email?: string): string {
  const home = antigravityProfileHome(profile, base);
  mkdirSync(home, { recursive: true });
  if (email) writeFileSync(join(home, "antigravity-oauth-token"), signInJson(email), { mode: 0o600 });
  return home;
}

function pinFile(pins: Partial<Record<AntigravityProfile, string>>): string {
  const path = join(tempDir("antigravity-pins-"), "antigravity-profiles.json");
  writeFileSync(path, JSON.stringify({ version: 1, profiles: pins }));
  return path;
}

function emptyPinPath(): string {
  return join(tempDir("antigravity-pins-empty-"), "state", "antigravity-profiles.json");
}

describe("antigravity profile pins: first sightings", () => {
  test("pins each profile to the account it is first seen with, and writes the file privately", () => {
    const base = tempDir("antigravity-base-");
    const homes = [profileWith(base, "primary", GMAIL), profileWith(base, "secondary", JOIN)];
    const path = emptyPinPath();
    const review = reviewProfileSignIns(homes, path);

    expect(review.homes).toEqual(homes);
    expect(review.swaps).toEqual([]);
    expect(review.problems).toEqual([]);
    expect(readProfilePins(path)).toEqual({ pins: { primary: GMAIL, secondary: JOIN }, unreadable: false });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);
  });

  test("a profile with no sign-in yet is left to the scan and pins nothing", () => {
    const base = tempDir("antigravity-base-");
    const homes = [profileWith(base, "primary"), profileWith(base, "secondary", JOIN)];
    const path = emptyPinPath();
    expect(reviewProfileSignIns(homes, path).homes).toEqual(homes);
    expect(readProfilePins(path).pins).toEqual({ secondary: JOIN });
  });

  test("the first profile to be judged claims an account both profiles show, and the other is the swap", () => {
    const base = tempDir("antigravity-base-");
    const homes = [profileWith(base, "secondary", GMAIL), profileWith(base, "primary", GMAIL)];
    const path = emptyPinPath();
    const review = reviewProfileSignIns(homes, path);

    expect(readProfilePins(path).pins).toEqual({ primary: GMAIL });
    expect(review.swaps).toEqual([{ profile: "secondary", observed: GMAIL, expected: undefined, owner: "primary" }]);
    expect(review.homes).toEqual([homes[1]!]);
  });
});

describe("antigravity profile pins: swaps", () => {
  test("holds back a profile signed in as another profile's account, and keeps the other profile", () => {
    const base = tempDir("antigravity-base-");
    const primary = profileWith(base, "primary", GMAIL);
    const secondary = profileWith(base, "secondary", GMAIL);
    const path = pinFile({ primary: GMAIL, secondary: JOIN });
    const review = reviewProfileSignIns([primary, secondary], path);

    expect(review.homes).toEqual([primary]);
    expect(review.swaps).toEqual([{ profile: "secondary", observed: GMAIL, expected: JOIN, owner: "primary" }]);
    expect(review.problems).toEqual([]);
    expect(readProfilePins(path).pins).toEqual({ primary: GMAIL, secondary: JOIN });
  });

  test("holds back a profile signed in as an account that is not its pin", () => {
    const base = tempDir("antigravity-base-");
    const primary = profileWith(base, "primary", GMAIL);
    const secondary = profileWith(base, "secondary", "someone@else.example");
    const review = reviewProfileSignIns([primary, secondary], pinFile({ primary: GMAIL, secondary: JOIN }));

    expect(review.homes).toEqual([primary]);
    expect(review.swaps).toEqual([{ profile: "secondary", observed: "someone@else.example", expected: JOIN, owner: undefined }]);
  });

  test("an unpinned profile showing an account pinned to the other is a swap, not a new pin", () => {
    const base = tempDir("antigravity-base-");
    const primary = profileWith(base, "primary", GMAIL);
    const secondary = profileWith(base, "secondary", GMAIL);
    const path = pinFile({ primary: GMAIL });
    const review = reviewProfileSignIns([primary, secondary], path);

    expect(review.swaps).toEqual([{ profile: "secondary", observed: GMAIL, expected: undefined, owner: "primary" }]);
    expect(readProfilePins(path).pins).toEqual({ primary: GMAIL });
  });

  test("a profile whose own sign-in is matched by a case-different address still matches its pin", () => {
    const base = tempDir("antigravity-base-");
    const secondary = profileWith(base, "secondary", JOIN.toUpperCase());
    const review = reviewProfileSignIns([secondary], pinFile({ secondary: JOIN }));
    expect(review.swaps).toEqual([]);
    expect(review.homes).toEqual([secondary]);
  });

  test("unreadable pins: nothing is judged, nothing is written, and the problem is named", () => {
    const base = tempDir("antigravity-base-");
    const primary = profileWith(base, "primary", GMAIL);
    const secondary = profileWith(base, "secondary", GMAIL);
    const path = join(tempDir("antigravity-pins-bad-"), "antigravity-profiles.json");
    writeFileSync(path, "{not json");
    const review = reviewProfileSignIns([primary, secondary], path);

    expect(review.homes).toEqual([primary, secondary]);
    expect(review.swaps).toEqual([]);
    expect(review.problems).toEqual(["Antigravity profile pins could not be read, so profile sign-ins were not checked"]);
    expect(readFileSync(path, "utf8")).toBe("{not json");
  });
});

describe("antigravity profile pins: the pin file", () => {
  test("reads only the two known profiles with one address each", () => {
    expect(readProfilePins(pinFile({ primary: GMAIL })).unreadable).toBe(false);
    expect(readProfilePins(pinFile({ primary: GMAIL, secondary: GMAIL })).unreadable).toBe(true);
    expect(readProfilePins(pinFile({ tertiary: JOIN } as never)).unreadable).toBe(true);
    expect(readProfilePins(pinFile({ primary: "not-an-address" })).unreadable).toBe(true);
  });

  test("a missing file is an empty set, not an error", () => {
    expect(readProfilePins(emptyPinPath())).toEqual({ pins: {}, unreadable: false });
  });

  test("refuses to move an account another profile already holds", () => {
    const path = pinFile({ primary: GMAIL });
    expect(() => writeProfilePin(path, "secondary", GMAIL)).toThrow("edihasaj@gmail.com is already pinned to Antigravity Primary");
    expect(readProfilePins(path).pins).toEqual({ primary: GMAIL });
  });

  test("replaces only the named profile's pin", () => {
    const path = pinFile({ primary: GMAIL });
    writeProfilePin(path, "secondary", JOIN);
    expect(readProfilePins(path).pins).toEqual({ primary: GMAIL, secondary: JOIN });
  });

  test("refuses to write through a symbolic link", () => {
    const target = pinFile({});
    const link = join(tempDir("antigravity-pins-link-"), "antigravity-profiles.json");
    symlinkSync(target, link);
    expect(() => writeProfilePin(link, "primary", GMAIL)).toThrow("symbolic link");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  test("the default location is the user's state directory, overridable by environment", () => {
    expect(defaultPinsPath({}, "/home/tester")).toBe("/home/tester/.local/state/spendwatch/antigravity-profiles.json");
    expect(defaultPinsPath({ SPENDWATCH_ANTIGRAVITY_PINS: "/tmp/pins.json" }, "/home/tester")).toBe("/tmp/pins.json");
    expect(existsSync(defaultPinsPath({ SPENDWATCH_ANTIGRAVITY_PINS: "/tmp/pins.json" }, "/home/tester"))).toBe(false);
  });
});

describe("antigravity profile pins: judgement, message and record", () => {
  const pins: ProfilePins = { primary: GMAIL, secondary: JOIN };

  test("judges the four cases", () => {
    expect(judgeProfileSignIn("secondary", JOIN, pins)).toEqual({ kind: "matches" });
    expect(judgeProfileSignIn("secondary", GMAIL, pins)).toEqual({ kind: "swapped", expected: JOIN, owner: "primary" });
    expect(judgeProfileSignIn("secondary", "x@y.example", pins)).toEqual({ kind: "swapped", expected: JOIN });
    expect(judgeProfileSignIn("secondary", "x@y.example", {})).toEqual({ kind: "unpinned" });
  });

  test("the message names the profile, the observed account and the expected one", () => {
    const swap = { profile: "secondary" as const, observed: GMAIL, expected: JOIN, owner: "primary" as const };
    expect(profileSwapMessage(swap)).toBe(
      "Antigravity Secondary: T3 is running as edihasaj@gmail.com, expected edi@joinfella.com; that account is pinned to Antigravity Primary — sign in again");
    expect(profileSwapMessage({ profile: "secondary", observed: "x@y.example", expected: JOIN })).toBe(
      "Antigravity Secondary: T3 is running as x@y.example, expected edi@joinfella.com — sign in again");
  });

  test("the record is the dashboard's authentication-required shape, and it names only addresses", () => {
    const swap = { profile: "secondary" as const, observed: GMAIL, expected: JOIN };
    expect(authenticationRecord(swap, "studio")).toEqual({
      kind: "authentication-required",
      provider: "gemini",
      device: "studio",
      account: JOIN,
      profile: "secondary",
      signedInAs: GMAIL,
    });
    expect(authenticationRecord({ profile: "primary", observed: GMAIL }, "studio")).not.toHaveProperty("account");
  });
});
