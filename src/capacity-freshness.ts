// A quota snapshot only describes the cycle it was taken in. Once the cycle
// resets, or the collector stops refreshing, the stored percentage stops being
// an answer to "how much is left right now" — it becomes history. Rendering it
// as current capacity is worse than rendering nothing, because it reads as a
// live measurement.
import type { LimitWindow } from "./limits";

export type WindowFreshness = "live" | "stale" | "expired";

const STALE_FLOOR_MS = 5 * 60_000;
const STALE_CEILING_MS = 7 * 60_000;
const STALE_WINDOW_FRACTION = 0.05;

/** A sample may lag by 5% of its window, bounded to 5–7 minutes, or 5 minutes without a usable length. */
export function staleAfterMs(windowMinutes: unknown): number {
  if (typeof windowMinutes !== "number" || !Number.isFinite(windowMinutes) || windowMinutes <= 0) {
    return STALE_FLOOR_MS;
  }
  const budget = windowMinutes * 60_000 * STALE_WINDOW_FRACTION;
  return Math.min(STALE_CEILING_MS, Math.max(STALE_FLOOR_MS, budget));
}

export function windowFreshness(window: LimitWindow, updatedAt: string | undefined, nowMs: number): WindowFreshness {
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  if (Number.isFinite(resetsAt) && resetsAt <= nowMs) return "expired";
  const sampledAt = updatedAt ? Date.parse(updatedAt) : Number.NaN;
  if (!Number.isFinite(sampledAt)) return "stale";
  // A clock-ahead collector must not make an old percentage appear live.
  if (sampledAt > nowMs) return "stale";
  if (nowMs - sampledAt > staleAfterMs(window.windowMinutes)) return "stale";
  return "live";
}

export function isWindowLive(window: LimitWindow, updatedAt: string | undefined, nowMs: number): boolean {
  return windowFreshness(window, updatedAt, nowMs) === "live";
}
