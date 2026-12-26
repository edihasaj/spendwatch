import { expect, test } from "bun:test";
import { normalizeCodexLimits, predictWindow, renderLimitsHtml, type CapacityPrediction, type LimitWindow } from "../src/limits";

const now = "2026-08-10T02:00:00.000Z";
const nowMs = Date.parse(now);
const timing = { windowMinutes: 300, resetsAt: "2026-08-10T05:00:00.000Z" };
const reported: CapacityPrediction = {
  deltaPercent: 17,
  expectedUsedPercent: 63,
  willLastToReset: false,
  runsOutAt: "2026-08-10T03:15:00.000Z",
  source: "reported",
};
const earlyRunOut: CapacityPrediction = {
  deltaPercent: 40,
  expectedUsedPercent: 40,
  willLastToReset: false,
  runsOutAt: "2026-08-10T02:30:00.000Z",
  source: "linear",
};

test("skips quota predictions with invalid usage", () => {
  const invalidUsage = [
    {},
    ...[NaN, Infinity, -Infinity, undefined, null, "80"].map((usedPercent) => ({ usedPercent })),
  ];
  for (const usage of invalidUsage) {
    const window = { ...timing, ...usage } as LimitWindow;
    expect(predictWindow(window, nowMs)).toBeUndefined();
    expect(predictWindow({ ...window, prediction: reported }, nowMs)).toBeUndefined();
  }
});

test("preserves exact quota predictions with finite usage", () => {
  const predict = (usedPercent: number) => predictWindow({ ...timing, usedPercent }, nowMs);
  expect(predict(40)).toStrictEqual({
    deltaPercent: 0,
    expectedUsedPercent: 40,
    willLastToReset: true,
    runsOutAt: undefined,
    source: "linear",
  });
  expect(predict(80)).toStrictEqual(earlyRunOut);
  expect(predict(0)).toStrictEqual({
    deltaPercent: -40,
    expectedUsedPercent: 40,
    willLastToReset: true,
    source: "linear",
  });
  expect(predict(100)).toStrictEqual({
    deltaPercent: 60,
    expectedUsedPercent: 40,
    willLastToReset: false,
    runsOutAt: now,
    source: "linear",
  });
  expect(predict(-5)).toStrictEqual(predict(0));
  expect(predict(150)).toStrictEqual(predict(100));
  expect(predictWindow({ ...timing, usedPercent: 80, prediction: reported }, nowMs)).toBe(reported);
});

test("renders valid quota forecasts beside an invalid window", () => {
  const html = renderLimitsHtml([{
    provider: "codex",
    email: "quota@example.com",
    plan: "Plus",
    devices: [],
    updatedAt: now,
    session: { ...timing, usedPercent: 80 },
    weekly: { ...timing, windowMinutes: 10_080, usedPercent: NaN },
  }], { generatedAt: nowMs });

  const windows = html.match(/<section class="limit [^"]+">[\s\S]*?<\/section>/g) ?? [];
  expect(windows).toHaveLength(2);
  const [session, weekly] = windows;
  expect(session).toContain("5-hour window");
  expect(session).toContain('class="pace-marker deficit" style="--pace-position:60%"');
  expect(session).toContain("40% over pace");
  expect(session).toContain('data-exhaust="2026-08-10T02:30:00.000Z"');
  expect(weekly).toContain("Weekly window");
  expect(weekly).not.toContain('class="pace-marker');
  expect(weekly).not.toContain('class="pace"');
  expect(weekly).not.toContain("data-exhaust");
});

test("normalizes a provider's numeric usage string before predicting", () => {
  const [account] = normalizeCodexLimits({
    provider: "codex",
    account: "quota@example.com",
    usage: { primary: { ...timing, usedPercent: "80" } },
  });

  const session = account?.session;
  expect(session?.usedPercent).toBe(80);
  expect(session && predictWindow(session, nowMs)).toStrictEqual(earlyRunOut);
});
