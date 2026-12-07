import { predictWindow } from "./capacity-prediction";
import type { LimitWindow } from "./limits";
import { UTILIZATION_TARGET_PERCENT, type AccountUtilizationPlan } from "./capacity-planner";

const esc = (value: string): string => value.replace(/[&<>"']/g, char => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]!));

function actionLabel(plan: AccountUtilizationPlan): string {
  if (plan.action === "more") return plan.confidence === "early" ? "Shift away" : "More capacity";
  if (plan.action === "less") return "Less capacity";
  if (plan.action === "keep") return "Keep";
  if (plan.action === "rebalance") return plan.confidence === "early" ? "Shift here" : "Rebalance";
  return "Needs data";
}

// Identity, current usage and reset already appear above this disclosure.
export function renderCapacityPlan(plan: AccountUtilizationPlan): string {
  const window = plan.window;
  const projected = window?.projectedUsedPercent === undefined
    ? window ? "Awaiting live use" : plan.currentValue ?? "90% target"
    : `${Math.round(window.projectedUsedPercent)}% ${plan.confidence === "early" ? "live projection" : "projected"}`;
  const required = window?.requiredRate === undefined
    ? plan.paceValue
    : window.remainingToTargetPercent <= 0
      ? "Target banked"
      : `${window.requiredRate.toFixed(window.requiredRate < 10 ? 1 : 0)} pts / ${window.rateUnit}`;
  return `<details class="capacity-plan action-${plan.action}" data-utilization-key="${esc(`${plan.provider}:${plan.account.toLowerCase()}${plan.resourceKey ? `:${plan.resourceKey}` : ""}`)}">
    <summary><span class="plan-action">${plan.resourceKey ? `${esc(plan.resource)} · ` : ""}${actionLabel(plan)}</span><span class="plan-projection">${esc(projected)}</span></summary>
    <div class="plan-body"><div class="plan-target">${esc(plan.resource)} · target ${UTILIZATION_TARGET_PERCENT}%${required ? `<strong>${esc(required)}</strong>` : ""}</div><p>${esc(plan.detail)}</p></div>
  </details>`;
}

function paceLabel(window: LimitWindow, nowMs: number): string | undefined {
  const prediction = predictWindow(window, nowMs);
  if (!prediction) return undefined;
  const roundedDelta = Math.round(Math.abs(prediction.deltaPercent));
  return roundedDelta <= 2
    ? "On pace"
    : prediction.deltaPercent > 0
      ? `${roundedDelta}% over pace`
      : `${roundedDelta}% under pace`;
}

// One run-out verdict per window. The recent burn rate is the more current
// signal, so it wins when it has a reading; otherwise the cycle-average pace
// supplies the forecast. The client hydrates data-exhaust into "Runs out in …".
function runOutForecast(window: LimitWindow, nowMs: number): string | undefined {
  if (window.usedPercent >= 100) return `<strong title="This window is used up">Ran out</strong>`;
  const burn = window.burn;
  if (burn) {
    const basis = `From the last ${burn.lookbackMinutes} minutes of use`;
    if (burn.ratePerHour <= 0 || burn.lastsToReset) return `<strong title="${esc(basis)}">Lasts until reset</strong>`;
    if (burn.runsOutAt) {
      return `<strong title="${esc(basis)}"><span class="exhaust" data-exhaust="${esc(burn.runsOutAt)}">Run-out forecast loading</span></strong>`;
    }
  }
  const prediction = predictWindow(window, nowMs);
  if (!prediction) return undefined;
  const basis = "From the average pace this cycle";
  if (prediction.willLastToReset) return `<strong title="${esc(basis)}">Lasts until reset</strong>`;
  if (prediction.runsOutAt) {
    return `<strong title="${esc(basis)}"><span class="exhaust" data-exhaust="${esc(prediction.runsOutAt)}">Run-out forecast loading</span></strong>`;
  }
  return undefined;
}

export function paceMarker(window: LimitWindow, nowMs: number, orientation: "remaining" | "used" = "remaining"): string {
  const prediction = predictWindow(window, nowMs);
  if (!prediction) return "";
  const expectedLeft = Math.min(100, Math.max(0, 100 - prediction.expectedUsedPercent));
  const expected = orientation === "used" ? 100 - expectedLeft : expectedLeft;
  const roundedDelta = Math.round(Math.abs(prediction.deltaPercent));
  const onPace = roundedDelta <= 2;
  const tone = onPace ? "steady" : prediction.deltaPercent > 0 ? "deficit" : "reserve";
  const trend = prediction.deltaPercent > 0 ? "over" : "under";
  const label = onPace
    ? `Expected pace: ${Math.round(expected)}% ${orientation === "used" ? "used" : "left"}, on pace`
    : `Expected pace: ${Math.round(expected)}% ${orientation === "used" ? "used" : "left"}, ${roundedDelta}% ${trend}`;
  return `<span class="pace-marker ${tone}" style="--pace-position:${expected}%" role="img" aria-label="${esc(label)}" title="${esc(label)}"><b></b><b></b><b></b></span>`;
}

/** Shared quota-window forecast beneath the progress bar. */
export function renderWindowPace(window: LimitWindow, nowMs: number): string {
  const pace = paceLabel(window, nowMs);
  const forecast = runOutForecast(window, nowMs);
  return pace || forecast ? `<div class="pace"><span>${esc(pace ?? "")}</span>${forecast ?? ""}</div>` : "";
}
