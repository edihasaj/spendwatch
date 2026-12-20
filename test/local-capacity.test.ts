import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { importCapacityHistory, writeCapacitySnapshot } from "../src/capacity-db";
import { normalizeAuthenticationRequirements } from "../src/capacity-dashboard";
import { buildUtilizationPlans } from "../src/capacity-planner";
import { normalizeCodexLimits, renderLimitsHtml, renderLimitsText } from "../src/limits";
import { tempDir } from "./tmp";

const qwen = (device: string, updatedAt: string, recentTokens: number, monthTokens: number, ready?: boolean, farm?: Record<string, unknown>) => ({
  provider: "qwen",
  account: "Local Qwen",
  usage: { accountEmail: "Local Qwen", loginMethod: "self-hosted", updatedAt },
  local: {
    unlimited: true,
    model: "qwen3.8-flash-next",
    ...(ready === undefined ? {} : { ready }),
    detail: "Spark route",
    ...(farm === undefined ? {} : { farm }),
  },
  sourceDevice: device,
  spend: {
    // These must never become a paid-provider estimate.
    recentUsd: 999,
    recentTokens,
    recentHours: 24,
    monthUsd: 999,
    monthTokens,
    monthDays: 30,
  },
});

describe("local Qwen capacity", () => {
  test("keeps only the newest snapshot per caller and sums callers", () => {
    const accounts = normalizeCodexLimits([
      qwen("studio", "2026-10-19T10:00:00Z", 100, 200, true),
      qwen("studio", "2026-10-19T10:05:00Z", 300, 400, true),
      qwen("macbook", "2026-10-19T10:04:00Z", 500, 600, true),
    ]);
    expect(accounts).toHaveLength(1);
    const account = accounts[0]!;
    expect(account.provider).toBe("qwen");
    expect(account.email).toBe("Local Qwen");
    expect(account.devices).toEqual(["macbook", "studio"]);
    expect(account.spend).toMatchObject({
      recentTokens: 800,
      monthTokens: 1000,
      recentUsd: 0,
      monthUsd: 0,
    });
    expect(account.updatedAt).toBe("2026-10-19T10:05:00Z");
    expect(account.local).toMatchObject({ unlimited: true, ready: true, model: "qwen3.8-flash-next" });
  });

  test("names the model served now, even while a machine on an older release still sends the old id", () => {
    const served = (device: string, at: string, model: string) => {
      const row = qwen(device, at, 1, 2, true);
      return { ...row, local: { ...row.local, model } };
    };
    const [account] = normalizeCodexLimits([
      served("studio", "2026-12-20T10:00:00Z", "muse-glimmer-1.5"),
      served("work", "2026-12-20T10:04:00Z", "qwen3.8-flash-next"),
    ]);
    expect(account!.local?.model).toBe("muse-glimmer-1.5");
    expect(account!.email).toBe("Local Qwen"); // the stored identity, so earlier history stays attached
    expect(account!.spend).toMatchObject({ recentTokens: 2, monthTokens: 4 });
    // After a real change back, the old reading ages out.
    expect(normalizeCodexLimits([
      served("studio", "2026-12-20T10:00:00Z", "muse-glimmer-1.5"),
      served("work", "2026-12-20T10:20:00Z", "qwen3.8-flash-next"),
    ])[0]!.local?.model).toBe("qwen3.8-flash-next");
  });

  test("does not call partial or missing readiness available", () => {
    const unknown = normalizeCodexLimits([qwen("studio", "2026-10-19T10:05:00Z", 3, 4)]);
    expect(unknown[0]!.local?.ready).toBeUndefined();
    const unavailable = normalizeCodexLimits([
      qwen("studio", "2026-10-19T10:05:00Z", 3, 4, true),
      qwen("macbook", "2026-10-19T10:06:00Z", 5, 6, false),
    ]);
    expect(unavailable[0]!.local?.ready).toBe(false);
  });

  test("renders a dedicated unlimited card with client token totals and no quota", () => {
    const account = normalizeCodexLimits([
      qwen("studio", "2026-10-19T10:05:00Z", 12_345, 67_890),
    ])[0]!;
    const html = renderLimitsHtml([account], {
      generatedAt: Date.parse("2026-10-19T10:06:00Z"),
    });
    const card = html.slice(html.indexOf('data-account-key="qwen:local qwen"'));
    const qwenCard = card.slice(0, card.indexOf("</article>"));
    expect(qwenCard).toContain("<h2>Local model</h2>");
    expect(qwenCard).toContain("qwen3.8-flash-next");
    expect(qwenCard).toContain("Unlimited");
    expect(qwenCard).toContain("12.3K tokens");
    expect(qwenCard).toContain("67.9K tokens");
    expect(qwenCard).not.toContain("Availability unknown");
    expect(qwenCard).not.toContain("$0 provider fee");
    expect(qwenCard).not.toContain("studio");
    expect(qwenCard).not.toContain("% left");
    expect(qwenCard).not.toContain("progressbar");
    expect(qwenCard).not.toContain("Reset time");
    expect(renderLimitsText([account])).toContain(
      "Local · qwen3.8-flash-next\tUnlimited\tMeasured 24h 12.3K tokens\tMeasured 30d 67.9K tokens",
    );
  });

  test("keeps measured usage distinct from unavailable usage without showing coverage prose", () => {
    const { spend: _missing, ...missingReport } = qwen("macbook", "2026-10-19T10:06:00Z", 999, 999, true);
    const account = normalizeCodexLimits([
      qwen("studio", "2026-10-19T10:05:00Z", 12, 34, true),
      missingReport,
    ])[0]!;
    expect(account.spend).toMatchObject({ recentTokens: 12, monthTokens: 34 });
    expect(account.local?.measuredDevices).toEqual(["studio"]);
    expect(account.local?.unmeasuredDevices).toEqual(["macbook"]);

    const html = renderLimitsHtml([account], { generatedAt: Date.parse("2026-10-19T10:07:00Z") });
    expect(html).toContain("Measured · 24h");
    expect(html).not.toContain("Partial client reports");
    expect(html).not.toContain("missing macbook");

    const unavailable = normalizeCodexLimits([missingReport])[0]!;
    expect(unavailable.spend).toBeUndefined();
    expect(renderLimitsHtml([unavailable], { generatedAt: Date.parse("2026-10-19T10:07:00Z") }))
      .toContain("Measured usage</span><strong>Unavailable");
  });

  test("rejects malformed token totals instead of coercing them to measured zero", () => {
    for (const malformed of [null, false, "", "   "]) {
      const input = qwen("studio", "2026-10-19T10:05:00Z", 12, 34, true);
      input.spend.recentTokens = malformed as never;
      input.spend.monthTokens = malformed as never;
      const account = normalizeCodexLimits([input])[0]!;
      expect(account.spend).toBeUndefined();
      expect(account.local?.measuredDevices).toEqual([]);
      expect(account.local?.unmeasuredDevices).toEqual(["studio"]);
    }
  });

  test("requires the explicit self-hosted unlimited declaration", () => {
    const invalid = qwen("studio", "2026-10-19T10:05:00Z", 1, 2, true);
    invalid.local.unlimited = false;
    expect(normalizeCodexLimits([invalid])).toEqual([]);
  });

  test("does not change the paid-capacity planner or recommendation set", () => {
    const account = normalizeCodexLimits([
      qwen("studio", "2026-10-19T10:05:00Z", 1, 2, true),
    ])[0]!;
    expect(buildUtilizationPlans([account], Date.parse("2026-10-19T10:06:00Z"))).toEqual([]);
  });

  test("never creates a quota history stream for unlimited local capacity", async () => {
    const account = normalizeCodexLimits([
      qwen("studio", "2026-10-19T10:05:00Z", 1, 2, true),
    ])[0]!;
    const directory = tempDir("spendwatch-local-qwen-");
    const database = join(directory, "capacity.db");
    const history = join(directory, "capacity.jsonl");
    expect(writeCapacitySnapshot(database, [account], { collectedAt: Date.parse("2026-10-19T10:06:00Z") }).rows).toBe(0);
    writeFileSync(history, JSON.stringify({
      provider: "qwen",
      account: "Local Qwen",
      device: "studio",
      sampledAt: "2026-10-19T10:05:00Z",
      windows: [{ kind: "weekly", usedPercent: 10, windowMinutes: 10_080 }],
    }));
    expect(await importCapacityHistory(database, [history])).toEqual({ inserted: 0, accepted: 0 });
  });

  test("farm figures are global: the merge keeps the newest reading and never sums", () => {
    const accounts = normalizeCodexLimits([
      qwen("studio", "2026-10-19T10:05:00Z", 1, 2, true, {
        slots: 8, running: 2, waiting: 1, streamTokensPerSecond: 33.3,
        observedAt: "2026-10-19T10:04:30Z",
      }),
      qwen("macbook", "2026-10-19T10:06:00Z", 3, 4, true, {
        slots: 8, running: 4, waiting: 0, streamTokensPerSecond: 31,
        observedAt: "2026-10-19T10:05:30Z", reserveSlots: 2,
      }),
    ]);
    // Newest reading only: running stays 4, not the 2+4 a sum would produce.
    expect(accounts[0]!.local?.farm).toEqual({
      slots: 8, running: 4, waiting: 0, streamTokensPerSecond: 31, reserveSlots: 2,
      observedAt: "2026-10-19T10:05:30Z",
    });

    // A farm reading survives while it is the newest, even if the newest
    // machine snapshot itself carries none.
    const carried = normalizeCodexLimits([
      qwen("studio", "2026-10-19T10:05:00Z", 1, 2, true, {
        slots: 8, running: 5, observedAt: "2026-10-19T10:05:00Z",
      }),
      qwen("macbook", "2026-10-19T10:06:00Z", 3, 4),
    ]);
    expect(carried[0]!.local?.farm).toMatchObject({ running: 5 });
  });

  test("drops a farm reading that carries no valid figures or no observation time", () => {
    for (const bad of [null, "x", {}, { slots: "eight" }, { slots: -1 }, { slots: 8 }]) {
      const account = normalizeCodexLimits([
        qwen("studio", "2026-10-19T10:05:00Z", 1, 2, true, bad as never),
      ])[0]!;
      expect(account.local?.farm).toBeUndefined();
    }
  });

  test("renders the farm line and marks an old reading not current", () => {
    const farm = { slots: 8, running: 2, waiting: 1, streamTokensPerSecond: 33.3, reserveSlots: 2, observedAt: "2026-10-19T10:05:30Z" };
    const account = normalizeCodexLimits([
      qwen("studio", "2026-10-19T10:05:00Z", 12_345, 67_890, true, farm),
    ])[0]!;
    const html = renderLimitsHtml([account], { generatedAt: Date.parse("2026-10-19T10:06:00Z") });
    const card = html.slice(html.indexOf('data-account-key="qwen:local qwen"'));
    const qwenCard = card.slice(0, card.indexOf("</article>"));
    expect(qwenCard).toContain("Farm");
    expect(qwenCard).toContain("3/8 busy · 1 waiting · 33 tok/s · up to 6");
    expect(qwenCard).not.toContain("not current");
    expect(renderLimitsText([account], Date.parse("2026-10-19T10:06:00Z")))
      .toContain("\tFarm 3/8 busy · 1 waiting · 33 tok/s · up to 6");

    // Just over one collector interval later it still counts as current.
    const lateHtml = renderLimitsHtml([account], { generatedAt: Date.parse("2026-10-19T10:11:00Z") });
    expect(lateHtml.slice(lateHtml.indexOf('data-account-key="qwen:local qwen"'))).not.toContain("· not current");

    // After two missed collector runs the same reading is history, shown as such.
    const staleHtml = renderLimitsHtml([account], { generatedAt: Date.parse("2026-10-19T10:20:00Z") });
    expect(staleHtml).toContain("unreadable stale");
    expect(staleHtml).toContain("· not current");
    expect(renderLimitsText([account], Date.parse("2026-10-19T10:20:00Z"))).toContain("(not current)");
  });

  test("shows nothing farm-related when no machine read the farm", () => {
    const account = normalizeCodexLimits([
      qwen("studio", "2026-10-19T10:05:00Z", 12, 34, true),
    ])[0]!;
    expect(account.local?.farm).toBeUndefined();
    const html = renderLimitsHtml([account], { generatedAt: Date.parse("2026-10-19T10:06:00Z") });
    const card = html.slice(html.indexOf('data-account-key="qwen:local qwen"'));
    expect(card.slice(0, card.indexOf("</article>"))).not.toContain("Farm");
    expect(renderLimitsText([account])).not.toContain("Farm");
  });

  test("never asks for OAuth to use the self-hosted route", () => {
    expect(normalizeAuthenticationRequirements([{
      kind: "authentication-required",
      provider: "qwen",
      device: "studio",
    }])).toEqual([]);
  });
});
