// The two T3 Antigravity provider instances Spendwatch names, and where T3 keeps each one's sign-in.
//
// T3 keys each provider directory by the SHA-256 of its instance ID. `antigravity` is the Primary profile and
// `antigravity-secondary` the Secondary one. Everything that needs a profile's home or name goes through here, so
// the credential reader, the account pins and the login command cannot disagree about which directory is which.
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export const ANTIGRAVITY_PROFILES = ["primary", "secondary"] as const;
export type AntigravityProfile = (typeof ANTIGRAVITY_PROFILES)[number];

const INSTANCE_IDS: Record<AntigravityProfile, string> = {
  primary: "antigravity",
  secondary: "antigravity-secondary",
};

const PROFILE_NAMES: Record<AntigravityProfile, string> = {
  primary: "Antigravity Primary",
  secondary: "Antigravity Secondary",
};

const PROFILE_HASHES = new Map(
  ANTIGRAVITY_PROFILES.map((profile) => [providerHash(INSTANCE_IDS[profile]), profile] as const),
);

function providerHash(instanceId: string): string {
  return createHash("sha256").update(instanceId).digest("hex");
}

export function isAntigravityProfile(value: unknown): value is AntigravityProfile {
  return typeof value === "string" && (ANTIGRAVITY_PROFILES as readonly string[]).includes(value);
}

/** The name the dashboard and the terminal use for a profile, e.g. `Antigravity Secondary`. */
export function antigravityProfileName(profile: AntigravityProfile): string {
  return PROFILE_NAMES[profile];
}

/** The profile a T3 `antigravity-acp` home belongs to, or undefined for any other directory. */
export function t3AntigravityProfileOf(home: string): AntigravityProfile | undefined {
  if (basename(home) !== "antigravity-acp") return undefined;
  return PROFILE_HASHES.get(basename(dirname(home)));
}

/** `<base>/.t3/userdata/providers/antigravity/<sha256 of instance id>`: the provider directory T3 owns. */
export function antigravityProviderDirectory(profile: AntigravityProfile, base = homedir()): string {
  return join(base, ".t3", "userdata", "providers", "antigravity", providerHash(INSTANCE_IDS[profile]));
}

/** The `antigravity-acp` app-data home inside a profile's provider directory: where its sign-in file lives. */
export function antigravityProfileHome(profile: AntigravityProfile, base = homedir()): string {
  return join(antigravityProviderDirectory(profile, base), "antigravity-acp");
}
