// The sign-in state of each T3 Antigravity profile, as the Gemini poll publishes it to the poll coordinator and the hosted
// Capacity page shows it. A state carries fixed fields only: the provider, the profile, the account the profile is pinned
// to, the account a swapped profile is signed in as, the state and when it was checked. No token, path or provider
// response is ever part of it, and the coordinator validates every field before it stores one.
//
// A state names the device (the Mac that holds the profiles) as well, because a coordinator row is keyed on it: two Macs
// can each pin a profile with the same name, and one Mac's healthy reading must never clear the other's notice.
//
// Why a coordinator path: a Mac that only runs `refresh-capacity.py --only-local` never publishes `authentication-required`
// notices, and the collector that does publish them reads only full-collector hosts. The Gemini poll already runs on the
// Mac that holds the profiles, so it reports their sign-in state on the same two-minute cadence as the quota.
import { ANTIGRAVITY_PROFILES, isAntigravityProfile, type AntigravityProfile } from "./antigravity-profiles";
import type { ProfilePins, ProfileSwap } from "./antigravity-profile-pins";
import type { CapacityAuthenticationRequirement } from "./capacity-dashboard";
import { coordinatorRequest, MAX_FUTURE_SNAPSHOT_SKEW_MS } from "./capacity-poll";
import { isAccountEmail } from "./gemini-credential";
import { isDeviceLabel } from "./source-device";

export const SIGN_IN_STATES = ["swapped", "signed-out", "healthy"] as const;
export type SignInState = (typeof SIGN_IN_STATES)[number];

/**
 * A state older than this is ignored by the page. The Gemini poll publishes every two minutes, so five missed cycles
 * means the Mac that reports the profiles is gone, and its last notice must not outlive it.
 */
export const SIGN_IN_STATE_MAX_AGE_MS = 10 * 60_000;

export interface SignInStateReport {
  provider: "gemini";
  /** The Mac whose profile this is: the label the collectors stamp on their rows. */
  device: string;
  profile: AntigravityProfile;
  /** The account the profile is pinned to: the account whose card and banner this state belongs to. */
  account: string;
  /** Swapped only: the account the profile is actually signed in as. */
  signedInAs?: string;
  state: SignInState;
  checkedAt: string;
}

const FIELDS = new Set(["provider", "device", "profile", "account", "signedInAs", "state", "checkedAt"]);

/**
 * Judges each pinned profile from the swaps found by the scan and what each profile's home says now. An unpinned profile
 * has no account to name on a card, so it is left out; the scan pins it on first sighting and reports it next cycle.
 */
export function profileSignInStates(input: {
  device: string;
  pins: ProfilePins;
  swaps: ProfileSwap[];
  observed: (profile: AntigravityProfile) => string | undefined;
  checkedAt: string;
}): SignInStateReport[] {
  const reports: SignInStateReport[] = [];
  for (const profile of ANTIGRAVITY_PROFILES) {
    const account = input.pins[profile];
    if (!account) continue;
    const swap = input.swaps.find((item) => item.profile === profile);
    const observed = swap ? swap.observed : input.observed(profile);
    const base = { provider: "gemini" as const, device: input.device, profile, account, checkedAt: input.checkedAt };
    if (!observed) reports.push({ ...base, state: "signed-out" });
    else if (!swap && observed.toLowerCase() === account.toLowerCase()) reports.push({ ...base, state: "healthy" });
    else reports.push({ ...base, state: "swapped", signedInAs: observed });
  }
  return reports;
}

/** The sign-in requirement a swapped or signed-out state shows on its account's card. A healthy state shows nothing. */
export function signInRequirement(report: SignInStateReport): CapacityAuthenticationRequirement | undefined {
  if (report.state === "healthy") return undefined;
  return {
    provider: "gemini",
    device: report.device,
    account: report.account,
    profile: report.profile,
    ...(report.state === "swapped" && report.signedInAs ? { signedInAs: report.signedInAs } : {}),
  };
}

/**
 * Validates a state the way the coordinator must before it stores one: an exact field set, a known profile, email
 * addresses only, a state that matches the fields it carries, and a timestamp that is not meaningfully in the future.
 * Throws one fixed message for every refusal, so a caller can answer 400 without echoing what it sent.
 */
export function sanitizeSignInState(value: unknown, now = Date.now()): SignInStateReport {
  const refuse = (): never => {
    throw new Error("invalid capacity sign-in state");
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) refuse();
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some((key) => !FIELDS.has(key))) refuse();
  const { provider, device, profile, account, signedInAs, state, checkedAt } = raw;
  const checkedMs = typeof checkedAt === "string" ? Date.parse(checkedAt) : Number.NaN;
  if (provider !== "gemini" || !isDeviceLabel(device) || !isAntigravityProfile(profile) ||
      typeof account !== "string" || !isAccountEmail(account) ||
      !(SIGN_IN_STATES as readonly unknown[]).includes(state) ||
      !Number.isFinite(checkedMs) || checkedMs > now + MAX_FUTURE_SNAPSHOT_SKEW_MS) refuse();
  const signedIn = signedInAs as unknown;
  if (state === "swapped") {
    // A swap names the account the profile is really in, which must differ from the one it is pinned to.
    if (typeof signedIn !== "string" || !isAccountEmail(signedIn) ||
        signedIn.toLowerCase() === (account as string).toLowerCase()) refuse();
  } else if (signedIn !== undefined) refuse();
  return {
    provider: "gemini",
    device,
    profile: profile as AntigravityProfile,
    account: account as string,
    ...(state === "swapped" ? { signedInAs: signedIn as string } : {}),
    state: state as SignInState,
    checkedAt: new Date(checkedMs).toISOString(),
  };
}

const signInKey = (device: string, profile: string, account: string) => `${device}\n${profile}\n${account.toLowerCase()}`;

/**
 * The dashboard's authentication list with the fresh coordinator states applied. A fresh state replaces a collector
 * notice for the same device, profile and pinned account, because it is the newer reading. A fresh healthy state clears
 * that device's notice, which is how a correct sign-in makes the banner disappear. Another device's notice is untouched.
 */
export function mergeAuthentication(
  collected: CapacityAuthenticationRequirement[],
  fresh: SignInStateReport[],
): CapacityAuthenticationRequirement[] {
  const covered = new Set(fresh.map((report) => signInKey(report.device, report.profile, report.account)));
  const kept = collected.filter((item) => !(item.provider === "gemini" && item.profile && item.account &&
    covered.has(signInKey(item.device, item.profile, item.account))));
  return [...kept, ...fresh.flatMap((report) => signInRequirement(report) ?? [])];
}

/**
 * Sends each state to the coordinator, one request per profile. A failed send is dropped without a report: the next
 * poll sends the state again, and the page ignores it once it is stale. The quota read never waits on this.
 */
export async function publishSignInStates(
  reports: SignInStateReport[],
  options: { coordinator: string; fetch?: typeof fetch; accessConfigPath?: string },
): Promise<void> {
  await Promise.allSettled(reports.map((report) => coordinatorRequest(options.coordinator, "signin", report, options)));
}
