// The Gemini quota card: one row per model allowance, read as Pro versus Flash.
//
// Gemini reports a fraction per model rather than the two shared windows Codex
// and Claude expose, so a single percentage would hide the model that actually
// stops work. The headline is the most constrained Pro bucket — the one an agent
// hits first — and every bucket then keeps its own row so Pro and Flash never
// blur together. Row markup matches the shared quota blocks so the same client
// script hydrates each reset time.
import { paceMarker, renderWindowPace } from "./capacity-card-plan";
import { windowFreshness } from "./capacity-freshness";
import { antigravityWeeklyCapped, geminiRowName, geminiWeekSummary, type GeminiQuota, type GeminiQuotaRow } from "./gemini-quota";
import { antigravityProfileName, isAntigravityProfile } from "./antigravity-profiles";
import type { CapacityAuthenticationRequirement } from "./capacity-dashboard";

const esc = (value: string) => value.replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]!));

const GROUP_LABEL = {
  pro: "Pro",
  flash: "Flash",
  "flash-lite": "Flash Lite",
  other: "Other models",
  "antigravity-gemini": "Gemini",
  "antigravity-partner": "Claude & GPT",
} as const;

const GROUP_ORDER = ["antigravity-gemini", "antigravity-partner", "pro", "flash", "flash-lite", "other"] as const;

/** A pool can hold a dozen model ids; the line names a few and the tooltip keeps them all. */
function modelSummary(models: string[]): string {
  return models.length > 3 ? `${models.length} models` : models.join(", ");
}

export interface GeminiCardAccount {
  gemini?: GeminiQuota;
  updatedAt?: string;
  /** Set when a T3 profile for this account is signed in as another one, so the card says so instead of "Not current". */
  signedInAs?: string;
  /** Set when the T3 profile for this account is signed out, so the card says so instead of "Not current". */
  signedOut?: boolean;
}

/**
 * Antigravity starts a pool's five-hour timer on first use, and until then reports a reset five hours from every
 * read. An untouched pool therefore has no reset worth counting down to.
 */
function notStarted(row: GeminiQuotaRow): boolean {
  return (row.family === "antigravity-gemini" || row.family === "antigravity-partner")
    && row.usedPercent === 0 && (!row.antigravityWindow || !row.resetsAt);
}

function resetSpan(row: GeminiQuotaRow, fallback: string): string {
  if (notStarted(row)) return `<span class="reset">Timer starts on first use</span>`;
  return `<span class="reset" data-reset="${esc(row.resetsAt ?? "")}">${row.resetsAt ? "Reset time loading" : fallback}</span>`;
}

function toneFor(remaining: number): string {
  return remaining <= 15 ? "danger" : remaining <= 35 ? "warn" : "good";
}

/** The headline block: the tightest Pro allowance, or the tightest row at all. */
function headlineBlock(row: GeminiQuotaRow, rows: GeminiQuotaRow[], updatedAt: string | undefined, nowMs: number,
  sign: Pick<GeminiCardAccount, "signedInAs" | "signedOut">): string {
  const name = geminiRowName(rows, row);
  const freshness = windowFreshness(
    { usedPercent: row.usedPercent, windowMinutes: row.windowMinutes, resetsAt: row.resetsAt },
    updatedAt, nowMs,
  );
  const models = row.models.join(", ");
  const summary = modelSummary(row.models);
  if (freshness !== "live") {
    const last = Math.round(100 - row.usedPercent);
    return `<section class="limit unreadable ${freshness}" title="This reading is no longer current">
    <div class="limit-head"><span>${esc(name)}</span><strong>${freshness === "expired" ? "Cycle ended" : sign.signedInAs ? `T3 is running as ${esc(sign.signedInAs)} — sign in again` : sign.signedOut ? "Signed out — sign in again" : "Not current"}</strong></div>
    <div class="track stale" role="img" aria-label="${esc(name)} is not current"><i style="width:${Math.min(100, Math.max(0, last))}%"></i></div>
    <div class="limit-meta"><span>Last read ${last}% left</span>${summary ? `<span title="${esc(models)}">${esc(summary)}</span>` : ""}</div>
  </section>`;
  }
  const left = Math.round(100 - row.usedPercent);
  const readAt = updatedAt ? Date.parse(updatedAt) : nowMs;
  const weekly = antigravityWeeklyCapped(row, Number.isFinite(readAt) ? readAt : nowMs);
  const spent = weekly
    ? `<strong class="word" title="The weekly limit is reached; the pool refills at the weekly reset">Weekly limit reached</strong>`
    : row.usedPercent >= 100
    ? `<strong class="word" title="This allowance is used up">Ran out</strong>`
    : `<strong>${left}% left</strong>`;
  // Only official duration buckets support the same pacing math as Codex and Claude.
  // An idle timer or a legacy nominal cycle must not invent a marker.
  const paced = Boolean(row.antigravityWindow && row.resetsAt);
  return `<section class="limit gemini-headline ${toneFor(left)}">
    <div class="limit-head"><span>${esc(name)}</span>${spent}</div>
    <div class="track" role="progressbar" aria-label="${esc(name)} remaining" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${left}"><i style="width:${Math.min(100, Math.max(0, left))}%"></i>${paced ? paceMarker(row, nowMs) : ""}</div>
    <div class="limit-meta">${resetSpan(row, "Resets on a Google schedule")}${summary ? `<span title="${esc(models)}">${esc(summary)}</span>` : ""}</div>
    ${paced ? renderWindowPace(row, nowMs) : ""}
  </section>`;
}

function bucketRow(row: GeminiQuotaRow, updatedAt: string | undefined, nowMs: number, name: string): string {
  const left = Math.round(100 - row.usedPercent);
  const freshness = windowFreshness(
    { usedPercent: row.usedPercent, windowMinutes: row.windowMinutes, resetsAt: row.resetsAt },
    updatedAt, nowMs,
  );
  // The absolute allowance is the figure Google shows in its own UI, so it reads
  // beside the percentage whenever the API reported one.
  // Without one the column stays empty rather than repeating the percentage beside it.
  const amount = row.remainingAmount !== undefined && row.limit !== undefined
    ? `${row.remainingAmount.toLocaleString()} of ${row.limit.toLocaleString()}`
    : "";
  const value = freshness === "live" ? `${left}% left` : `${left}% left · last read`;
  return `<div class="gemini-row" data-freshness="${freshness}" title="${esc(row.models.join(", "))}">`
    + `<span>${esc(name)}</span>`
    + `<strong>${esc(value)}</strong>`
    + `<span>${esc(amount)}</span>`
    + resetSpan(row, "No reset reported")
    + `</div>`;
}

function groupBlock(rows: GeminiQuotaRow[], family: GeminiQuotaRow["family"], updatedAt: string | undefined, nowMs: number): string {
  if (!rows.length) return "";
  // One row already names its allowance; a heading above it would only say the same words again.
  const heading = rows.length > 1
    ? `<span class="gemini-group-label" data-family="${family}">${esc(GROUP_LABEL[family])}</span>` : "";
  return `<div class="gemini-group">${heading}`
    + rows.map((row) => bucketRow(row, updatedAt, nowMs, geminiRowName(rows, row))).join("")
    + `</div>`;
}

const POOL_NAME = { "antigravity-gemini": "Gemini", "antigravity-partner": "Claude & GPT" } as const;

/**
 * The last seven days per pool, in full five-hour windows' worth. Google publishes no weekly figure, so this is
 * what the account actually spent; a pool that hit the weekly limit says so with the amount it took to get there.
 */
function weekBlock(quota: GeminiQuota, nowMs: number): string {
  if (!quota.week || quota.rows.some((row) => row.antigravityWindow === "weekly")) return "";
  const parts = (Object.keys(POOL_NAME) as Array<keyof typeof POOL_NAME>).flatMap((pool) => {
    const summary = geminiWeekSummary(quota.week?.[pool], nowMs);
    if (!summary.windows) return [];
    const amount = `${summary.windowsUsed.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${summary.windowsUsed === 1 ? "window" : "windows"}`;
    return [`${POOL_NAME[pool]} ${amount}${summary.capped ? " · weekly limit hit" : ""}`];
  });
  if (!parts.length) return "";
  return `<div class="limit-meta split gemini-week" title="Each five-hour window's peak use over the last 7 days, added up. Google publishes no weekly limit; a pool that hits it is marked.">`
    + `<span>This week</span><span>${esc(parts.join(" · "))}</span></div>`;
}

/**
 * The Authentication required banner for a Gemini profile. It names the exact command that signs that profile in again,
 * with the same copy button the setup panel uses, so the sign-in is one paste away.
 */
export function geminiAuthenticationHtml(item: CapacityAuthenticationRequirement): string {
  const profile = isAntigravityProfile(item.profile) ? item.profile : undefined;
  const who = profile ? antigravityProfileName(profile) : "Gemini";
  const account = item.account ? ` · ${item.account}` : "";
  const device = ` on ${item.device}`;
  const state = item.signedInAs ? ` — T3 is running as ${item.signedInAs} — sign in again`
    : item.account ? " — signed out — sign in again" : "";
  const command = profile ? `spendwatch antigravity-login --profile ${profile}` : "spendwatch antigravity-login --profile primary|secondary";
  return `<section class="auth-required" data-auth-provider="gemini" data-auth-profile="${esc(item.profile ?? "default")}">`
    + `<div><strong>Authentication required</strong><span>${esc(who)}${esc(account)}${esc(device)}${esc(state)}</span></div>`
    + `<span class="command"><code>${esc(command)}</code><button class="copy">COPY</button></span></section>`;
}

/** A placeholder-free card: no usable bucket means no rows to claim. */
export function geminiLimits(account: GeminiCardAccount, nowMs: number): string {
  const quota = account.gemini;
  if (!quota?.rows.length || !quota.headline) {
    return `<section class="limit unreadable"><div class="limit-head"><span>Gemini quota</span><strong>Unavailable</strong></div>`
      + `<div class="limit-meta"><span>No usable bucket in the last read</span></div></section>`;
  }
  // A card with one allowance is its headline; listing that allowance again below adds nothing.
  if (quota.rows.length === 1) return headlineBlock(quota.headline, quota.rows, account.updatedAt, nowMs, account) + weekBlock(quota, nowMs);
  // Antigravity's two pools are two allowances of equal standing, so each gets a bar like a Codex or Claude window.
  if (quota.rows.every((row) => row.family === "antigravity-gemini" || row.family === "antigravity-partner")) {
    return quota.rows.map((row) => headlineBlock(row, quota.rows, account.updatedAt, nowMs, account)).join("") + weekBlock(quota, nowMs);
  }
  const groups = GROUP_ORDER
    .map((family) => groupBlock(
      quota.rows.filter((row) => row.family === family), family, account.updatedAt, nowMs))
    .join("");
  return headlineBlock(quota.headline, quota.rows, account.updatedAt, nowMs, account) + groups;
}
