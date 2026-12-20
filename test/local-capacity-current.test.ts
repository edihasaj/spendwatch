import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Report } from "../src/aggregate";
import {
  collectLocalCapacity,
  LOCAL_PROVIDERS,
  localQwenTokens,
  parseFarmCapacity,
  type LocalCapacityDeps,
} from "../src/local-capacity-current";
import { normalizeCodexLimits } from "../src/limits";
import { tempDir } from "./tmp";

const NOW = Date.parse("2026-10-27T12:00:00Z");

function report(models: Array<Partial<Report["models"][number]>>, totalCost = 0, totalTokens = 0, source = "x"): Report {
  return {
    source, totalCost, totalTokens,
    models: models.map((m) => ({ model: "x", calls: 1, inTok: 0, outTok: 0, cacheReadTok: 0, cacheWriteTok: 0, cost: 0, ...m })),
  } as unknown as Report;
}

function deps(over: Partial<LocalCapacityDeps> = {}): LocalCapacityDeps {
  return {
    now: NOW,
    home: tempDir("local-capacity-home-"),
    reports: () => [],
    run: async () => ({ code: 1, stdout: "" }),
    which: () => null,
    exists: () => false,
    ...over,
  };
}

describe("local capacity collection", () => {
  test("offers only Local Qwen as a local card", () => {
    expect(LOCAL_PROVIDERS).toEqual(["qwen"]);
  });

  test("Local Qwen counts only the self-hosted model, whichever agent routed it", () => {
    const reports = [
      report([
        { model: "qwen3.8-flash-next", inTok: 10, outTok: 5, cacheReadTok: 100 },
        { model: "qwen/qwen3.8-flash-next", inTok: 1, outTok: 1, cacheWriteTok: 2 },
        { model: "codex/qwen3.8-flash-next", inTok: 3 },
        { model: "gpt-6.1-sol", inTok: 999 },
        { model: "qwen3.8-flash-next-other", inTok: 999 },
      ]),
    ];
    expect(localQwenTokens(reports)).toBe(10 + 5 + 100 + 1 + 1 + 2 + 3);
  });

  test("Local Qwen reports measured spend with no money, and notes the observation", async () => {
    const rows = await collectLocalCapacity(["qwen"], deps({
      reports: (days) => [report([{ model: "qwen3.8-flash-next", inTok: days === 1 ? 7 : 70 }])],
    })) as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].local.detail).toBe("Self-hosted Qwen usage recorded on this machine.");
    expect(rows[0].spend).toEqual({ recentUsd: 0, recentTokens: 7, recentHours: 24, monthUsd: 0, monthTokens: 70, monthDays: 30 });
  });

  test("Local Qwen is absent on a machine that neither has it configured nor used it", async () => {
    expect(await collectLocalCapacity(["qwen"], deps())).toEqual([]);
  });

  test("Local Qwen configured but unread omits spend rather than inventing zero", async () => {
    const rows = await collectLocalCapacity(["qwen"], deps({
      exists: (path) => path.endsWith("spark-implementer.config.toml"),
      reports: () => { throw new Error("report failed"); },
    })) as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].spend).toBeUndefined();
    expect(rows[0].local.detail).toBe("Self-hosted Qwen usage report unavailable on this machine.");
  });

  test("keeps the 30-day totals for half an hour and rereads them after", async () => {
    const home = tempDir("local-capacity-cache-");
    let stored: unknown;
    const cache = { read: () => stored, write: (value: unknown) => { stored = value; } };
    const run = async (offsetMs: number, monthTokens: number) => {
      const windows: number[] = [];
      const rows = await collectLocalCapacity(["qwen"], deps({
        home, cache, now: NOW + offsetMs,
        reports: (days) => { windows.push(days); return [report([{ model: "qwen3.8-flash-next", inTok: days === 1 ? 10 : monthTokens }])]; },
      })) as any[];
      return { windows, month: rows[0].spend.monthTokens, recent: rows[0].spend.recentTokens };
    };
    expect(await run(0, 900)).toEqual({ windows: [1, 30], month: 900, recent: 10 });
    // Ten minutes later only the day is read; the month still comes from the first read.
    expect(await run(10 * 60_000, 5000)).toEqual({ windows: [1], month: 900, recent: 10 });
    expect(await run(31 * 60_000, 5000)).toEqual({ windows: [1, 30], month: 5000, recent: 10 });
  });

  test("ignores a cached month that is malformed or dated in the future", async () => {
    const home = tempDir("local-capacity-badcache-");
    for (const bad of [{ at: NOW + 60_000, qwenTokens: 1 }, { at: NOW, qwenTokens: "x" }, "junk", null]) {
      const windows: number[] = [];
      await collectLocalCapacity(["qwen"], deps({
        home, cache: { read: () => bad, write: () => {} },
        reports: (days) => { windows.push(days); return []; },
      }));
      expect(windows).toEqual([1, 30]);
    }
  });

  test("counts usage under the current and the earlier local model id", async () => {
    const reports = [report([
      { model: "qwen3.8-flash-next", inTok: 10 }, { model: "muse-glimmer-1.5", inTok: 5, outTok: 1 },
      { model: "codex/muse-glimmer-1.5", inTok: 2 }, { model: "meta/muse-glimmer-1.5", inTok: 999 },
    ])];
    expect(localQwenTokens(reports)).toBe(18);
    const body = { models: [{ id: "muse-glimmer-1.5", max_concurrent_requests: 16 }, { id: "qwen3.8-flash-next", max_concurrent_requests: 16 }] };
    const row = async (farmCapacity: () => Promise<unknown>) =>
      ((await collectLocalCapacity(["qwen"], deps({ reports: () => reports, farmCapacity }))) as any[])[0];
    expect((await row(async () => body)).local).toMatchObject({ model: "muse-glimmer-1.5", farm: { slots: 16 } });
    expect((await row(async () => ({ models: [{ id: "next-model", max_concurrent_requests: 4 }] }))).local.model).toBe("next-model");
    expect((await row(async () => { throw new Error("down"); })).local).toMatchObject({ model: "muse-glimmer-1.5" });
  });

  test("parses a full farm reading", () => {
    expect(parseFarmCapacity({
      object: "inference_capacity", version: 1, observed_at: 1797330123, complete: true,
      models: [{ id: "qwen3.8-flash-next", max_concurrent_requests: 8 }],
      running_requests: 5, waiting_requests: 1,
      generation_tokens_per_second: 30, stream_tokens_per_second: 33.3, speed_window_seconds: 59,
    }, "2026-10-19T10:00:00.000Z")).toEqual({
      slots: 8, running: 5, waiting: 1, streamTokensPerSecond: 33.3,
      observedAt: new Date(1797330123 * 1000).toISOString(),
    });
  });

  test("parses a farm reading with the optional keys omitted, keeping them absent not zero", () => {
    const reading = parseFarmCapacity({
      models: [{ id: "qwen3.8-flash-next", max_concurrent_requests: 8 }],
    }, "2026-10-19T10:00:00.000Z");
    expect(reading).toEqual({ slots: 8, observedAt: "2026-10-19T10:00:00.000Z" });
    // The total generation rate is never shown as a per-stream speed, so a
    // body with only that figure names nothing and is not a reading.
    expect(parseFarmCapacity({ generation_tokens_per_second: 27.5 }, "x")).toBeUndefined();
    expect(parseFarmCapacity({ models: [{ id: "m" }], running_requests: -1 }, "x")).toBeUndefined();
    expect(parseFarmCapacity(null, "x")).toBeUndefined();
    expect(parseFarmCapacity("junk", "x")).toBeUndefined();
  });

  test("Local Qwen carries the farm reading and the routed reserve note", async () => {
    let calls = 0;
    const rows = await collectLocalCapacity(["qwen"], deps({
      reports: (days) => [report([{ model: "qwen3.8-flash-next", inTok: days === 1 ? 7 : 70 }])],
      farmCapacity: async () => {
        calls += 1;
        return {
          observed_at: NOW / 1000,
          models: [{ id: "qwen3.8-flash-next", max_concurrent_requests: 8 }],
          running_requests: 2, waiting_requests: 1, stream_tokens_per_second: 33.3,
        };
      },
      farmReserve: async () => 2,
    })) as any[];
    expect(calls).toBe(1); // one read per run, however the card is built
    expect(rows[0].local.farm).toEqual({
      slots: 8, running: 2, waiting: 1, streamTokensPerSecond: 33.3, reserveSlots: 2,
      observedAt: new Date(NOW).toISOString(),
    });
  });

  test("any farm read failure omits the farm and keeps everything else", async () => {
    for (const farmCapacity of [
      undefined, // no dependency at all
      async () => { throw new Error("no token file"); },
      async () => undefined, // network error or non-200
      async () => { throw new SyntaxError("bad JSON"); },
      async () => ({ not: "a capacity body" }),
    ]) {
      const rows = await collectLocalCapacity(["qwen"], deps({
        reports: (days) => [report([{ model: "qwen3.8-flash-next", inTok: days === 1 ? 7 : 70 }])],
        ...(farmCapacity ? { farmCapacity } : {}),
      })) as any[];
      expect(rows).toHaveLength(1);
      expect(rows[0].local.farm).toBeUndefined();
      expect(rows[0].spend).toMatchObject({ recentTokens: 7, monthTokens: 70 });
    }
  });

  test("a failing routed reserve keeps the farm reading without the note", async () => {
    const rows = await collectLocalCapacity(["qwen"], deps({
      reports: (days) => [report([{ model: "qwen3.8-flash-next", inTok: days === 1 ? 1 : 1 }])],
      farmCapacity: async () => ({ models: [{ max_concurrent_requests: 8 }] }),
      farmReserve: async () => { throw new Error("routed missing"); },
    })) as any[];
    expect(rows[0].local.farm).toEqual({ slots: 8, observedAt: new Date(NOW).toISOString() });
  });

  test("never asks the farm router when no card is shown", async () => {
    let calls = 0;
    const rows = await collectLocalCapacity(["qwen"], deps({
      farmCapacity: async () => { calls += 1; return {}; },
    }));
    expect(rows).toEqual([]);
    expect(calls).toBe(0);
  });

});
