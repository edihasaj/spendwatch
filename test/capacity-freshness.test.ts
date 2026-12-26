import { expect, test } from "bun:test";
import { loadBurnForecasts } from "../src/capacity-burn";
import { staleAfterMs, windowFreshness } from "../src/capacity-freshness";
import { buildUtilizationPlans, recommendAccount } from "../src/capacity-planner";
import { evaluateGuard } from "../src/guard";
import type { CodexLimitAccount, LimitWindow } from "../src/limits";

const nowMs = Date.parse("2026-10-20T12:00:00Z");
const quota = { usedPercent: 12, resetsAt: "2026-10-20T16:00:00Z" };
const sampleAtAge = (ageMs: number) => new Date(nowMs - ageMs).toISOString();

test("unusable quota lengths use the five-minute lag budget", () => {
  const budgetMs = 5 * 60_000;
  for (const length of [undefined, null, "invalid", "300", NaN, Infinity, -Infinity, 0, -5]) {
    const window = (length === undefined ? quota : { ...quota, windowMinutes: length }) as LimitWindow;
    expect(staleAfterMs(length)).toBe(budgetMs);
    expect(windowFreshness(window, sampleAtAge(budgetMs - 1), nowMs)).toBe("live");
    expect(windowFreshness(window, sampleAtAge(budgetMs), nowMs)).toBe("live");
    expect(windowFreshness(window, sampleAtAge(budgetMs + 1), nowMs)).toBe("stale");
  }
});

test("usable quota lengths retain their exact lag budgets", () => {
  for (const [windowMinutes, budgetMinutes] of [[60, 5], [120, 6], [300, 7], [10_080, 7]]) {
    const budgetMs = budgetMinutes * 60_000;
    const window = { ...quota, windowMinutes };
    expect(staleAfterMs(windowMinutes)).toBe(budgetMs);
    expect(windowFreshness(window, sampleAtAge(budgetMs - 1), nowMs)).toBe("live");
    expect(windowFreshness(window, sampleAtAge(budgetMs), nowMs)).toBe("live");
    expect(windowFreshness(window, sampleAtAge(budgetMs + 1), nowMs)).toBe("stale");
  }
});

test("quota freshness preserves sample and reset precedence", () => {
  for (const windowMinutes of [300, NaN]) {
    const window = { ...quota, windowMinutes };
    for (const updatedAt of [undefined, "invalid", sampleAtAge(-1)]) {
      expect(windowFreshness(window, updatedAt, nowMs)).toBe("stale");
      for (const resetsAt of [sampleAtAge(0), sampleAtAge(1)]) {
        expect(windowFreshness({ ...window, resetsAt }, updatedAt, nowMs)).toBe("expired");
      }
    }
  }
});

test("old quota readings with unusable lengths cannot drive capacity decisions", () => {
  const account: CodexLimitAccount = {
    provider: "codex",
    email: "old@example.com",
    plan: "pro",
    devices: [],
    updatedAt: sampleAtAge(6 * 60_000),
    weekly: { ...quota, windowMinutes: NaN },
  };
  const guardOptions = { window: "weekly", minimumPercent: 10, nowMs } as const;
  const guard = evaluateGuard([account], guardOptions);
  expect(guard).toMatchObject({ decision: "unknown", exitCode: 69, reason: "weekly reading is not current" });
  expect(guard.remainingPercent).toBeUndefined();
  expect(recommendAccount([account], [], nowMs)).toBeUndefined();
  const plans = buildUtilizationPlans([account], nowMs);
  expect(plans).toHaveLength(1);
  expect(plans[0]).toMatchObject({ action: "measure", confidence: "unavailable", currentValue: "Reading is not current" });
  expect(plans[0]?.window).toBeUndefined();
  expect(loadBurnForecasts("unused", [account], nowMs, () => {
    throw new Error("Stale readings should not query burn history");
  }).size).toBe(0);

  const healthy = { ...account, email: "healthy@example.com", weekly: { ...quota, windowMinutes: 10_080 } };
  expect(evaluateGuard([healthy], guardOptions).decision).toBe("ok");
  expect(recommendAccount([account, healthy], [], nowMs)?.account).toBe(healthy.email);
  expect(buildUtilizationPlans([healthy], nowMs)[0]?.window).toBeDefined();
});
