import { describe, expect, test } from "bun:test";
import { buildUtilizationPlans, planWindowUtilization } from "../src/capacity-planner";
import { geminiQuotaFromRows } from "../src/gemini-quota";
import type { CodexLimitAccount, LimitWindow } from "../src/limits";

const reset = Date.parse("2026-08-18T00:00:00Z");
const window = (usedPercent: number): LimitWindow => ({
  usedPercent,
  resetsAt: new Date(reset).toISOString(),
  windowMinutes: 7 * 24 * 60,
});

describe("90% capacity utilization planning", () => {
  test("calculates the pace required from now to the target", () => {
    const plan = planWindowUtilization(window(45), Date.parse("2026-08-12T12:00:00Z"));
    expect(plan?.targetPercent).toBe(90);
    expect(plan?.remainingToTargetPercent).toBe(45);
    expect(plan?.rateUnit).toBe("day");
    expect(plan?.requiredRate).toBeCloseTo(8.18, 1);
    expect(plan?.projectedUsedPercent).toBeCloseTo(210, 0);
    expect(plan?.action).toBe("more");
  });

  test("uses live pace for routing during an early cycle", () => {
    const plan = planWindowUtilization(window(1), Date.parse("2026-08-11T06:00:00Z"));
    expect(plan?.confidence).toBe("early");
    expect(plan?.projectedUsedPercent).toBeCloseTo(28, 0);
    expect(plan?.action).toBe("rebalance");
  });

  test("shifts work away immediately when early live pace predicts exhaustion", () => {
    const plan = planWindowUtilization(window(29), Date.parse("2026-08-11T06:00:00Z"));
    expect(plan?.confidence).toBe("early");
    expect(plan?.projectedUsedPercent).toBeGreaterThan(100);
    expect(plan?.action).toBe("more");
  });

  test("recommends less only after a mature, deeply underused cycle", () => {
    const plan = planWindowUtilization(window(25), Date.parse("2026-08-15T12:00:00Z"));
    expect(plan?.elapsedFraction).toBeGreaterThan(0.5);
    expect(plan?.projectedUsedPercent).toBeLessThan(60);
    expect(plan?.action).toBe("less");
  });

  test("keeps a plan projected into the target band", () => {
    const plan = planWindowUtilization(window(50), Date.parse("2026-08-15T00:00:00Z"));
    expect(plan?.projectedUsedPercent).toBeCloseTo(87.5, 1);
    expect(plan?.action).toBe("keep");
  });

  test("treats an exhausted allowance as a capacity shortage", () => {
    const accounts: CodexLimitAccount[] = [
      { provider: "claude", email: "maxed@example.com", plan: "Max", updatedAt: "2026-08-14T23:59:00Z", weekly: window(100), devices: [] },
    ];
    const [plan] = buildUtilizationPlans(accounts, Date.parse("2026-08-15T00:00:00Z"));
    expect(plan?.action).toBe("more");
    expect(plan?.detail).toContain("Allowance exhausted before reset");
  });

  test("stops pacing an account whose reading is no longer current", () => {
    const accounts: CodexLimitAccount[] = [
      { provider: "claude", email: "stale@example.com", plan: "Max", updatedAt: "2026-08-14T00:00:00Z", weekly: window(40), devices: [] },
    ];
    const [plan] = buildUtilizationPlans(accounts, Date.parse("2026-08-15T00:00:00Z"));
    expect(plan?.action).toBe("measure");
    expect(plan?.currentValue).toBe("Reading is not current");
    expect(plan?.detail).toContain("older than its cycle");
  });

  test("plans every official Gemini pool/window independently, including idle ones", () => {
    const now = Date.parse("2026-08-15T00:00:00Z");
    const rows = [
      { family: "antigravity-gemini", antigravityWindow: "weekly", models: [], usedPercent: 40, resetsAt: new Date(reset).toISOString() },
      { family: "antigravity-gemini", antigravityWindow: "5h", models: [], usedPercent: 20, resetsAt: new Date(now + 3 * 3600000).toISOString() },
      { family: "antigravity-partner", antigravityWindow: "weekly", models: [], usedPercent: 0 },
      { family: "antigravity-partner", antigravityWindow: "5h", models: [], usedPercent: 0 },
    ];
    const account: CodexLimitAccount = {
      provider: "gemini", email: "gemini@example.com", plan: "Antigravity", devices: [],
      updatedAt: new Date(now).toISOString(), gemini: geminiQuotaFromRows(rows),
    };
    const plans = buildUtilizationPlans([account], now);
    expect(plans).toHaveLength(4);
    expect(new Set(plans.map(plan => plan.resourceKey)).size).toBe(4);
    expect(plans[0]?.window?.rateUnit).toBe("day");
    expect(plans[1]?.window?.rateUnit).toBe("hour");
    expect(plans[2]?.currentValue).toBe("100% available");
    expect(plans[2]?.action).toBe("rebalance");
    expect(buildUtilizationPlans([account], now + 8 * 60000).every(plan => plan.action === "measure")).toBe(true);
    expect(buildUtilizationPlans([{ ...account, gemini: geminiQuotaFromRows(rows.slice(0, 1)) }], now)).toHaveLength(1);
  });

  test("plans only subscription-backed capacity", () => {
    const accounts: CodexLimitAccount[] = [
      { provider: "codex", email: "codex@example.com", plan: "Pro", updatedAt: "2026-08-14T23:59:00Z", weekly: window(30), devices: [] },
      {
        provider: "lokai",
        email: "Kimi K3 Cloud",
        plan: "Moonshot API",
        devices: [],
        route: {
          ready: true,
          detail: "Cloud API",
          balances: [{ currency: "USD", total: 7.81, granted: 2.81, toppedUp: 5 }],
        },
      },
      {
        provider: "openrouter",
        email: "OpenRouter account",
        plan: "Pay as you go",
        devices: [],
        openrouter: { balanceUsd: 4, totalCreditsUsd: 5, totalUsageUsd: 1 },
      },
    ];
    const plans = buildUtilizationPlans(accounts, Date.parse("2026-08-15T00:00:00Z"));
    expect(plans).toHaveLength(1);
    expect(plans[0]?.resource).toBe("Weekly allowance");
    expect(plans.some((plan) => plan.provider === "lokai")).toBe(false);
    expect(plans.some((plan) => plan.provider === "openrouter")).toBe(false);
  });
});
