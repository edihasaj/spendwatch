import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { usageEvents } from "../src/agent-usage";
import { summedUsageCost, usageCost } from "../src/pricing";
import { sourceLabel } from "../src/reports";
import { discover } from "../src/sources";
import { LEDGER_SOURCES, collectUsageLedger, defaultUsageLedger } from "../src/usage-ledger";
import { tempDir } from "./tmp";

const entry = (over: Record<string, unknown> = {}) => ({ driver_id: "azure-openai", provider_id: "azure:demo", model: "gpt-6-luna",
  input_tokens: 400_000_000, cached_input_tokens: 360_000_000, cache_write_input_tokens: 30_000_000, output_tokens: 9_000_000, cost_usd_micros: null, ...over });
const record = (attempt: string, over: Record<string, unknown> = {}, entries = [entry()]) =>
  ({ usage_version: "agent-usage.v1", attempt_id: attempt, updated_at: "2026-12-02T10:00:00.000Z", project: "owner/demo", entries, ...over });

function ledger(lines: unknown[], name = "azure.jsonl"): string {
  const path = join(tempDir("usage-ledger-"), name);
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  return path;
}
const api = (events: Iterable<any>) => [...events].find((event) => event.t === "api");

test("dates a record at its start, so a run that passes the 1st stays in the month it began", () => {
  const path = ledger([record("a", { started_at: "2026-11-30T23:00:00.000Z" }), record("b")]);
  expect(collectUsageLedger(path, "azure", 0).map((file) => new Date(api(file.events!()).ts).toISOString()))
    .toEqual(["2026-11-30T23:00:00.000Z", "2026-12-02T10:00:00.000Z"]);
  // The window still selects records by their last update, as the other usage records do.
  expect(collectUsageLedger(path, "azure", Date.parse("2026-12-01T00:00:00Z"))).toHaveLength(2);
});

test("prices a total of many requests at the standard rates, never at the long-context ones", () => {
  const usage = { input: 10_000_000, output: 9_000_000, cacheRead: 360_000_000, cache5m: 30_000_000, cache1h: 0 };
  const cost = api(collectUsageLedger(ledger([record("a")]), "azure", 0)[0]!.events!()).costUsd;
  expect(cost).toBeCloseTo((10 * 0.1 + 9 * 0.5 + 360 * 0.01 + 30 * 0.125), 6);
  expect(usageCost("gpt-6-luna", usage)).toBeGreaterThan(cost * 1.5);
  expect(summedUsageCost("a-model-without-a-price", usage)).toBeUndefined();
});

test("keeps a reported cost for Claude models and for other drivers, but not the Claude CLI's guess for a foreign model", () => {
  const cost = (over: Record<string, unknown>) => api(usageEvents(record("a", {}, [entry(over)]), { ts: 0, project: "demo" })[0]!.events).costUsd;
  expect(cost({ driver_id: "claude-primary", model: "claude-sonnet-5-5", cost_usd_micros: 5_000_000 })).toBe(5);
  expect(cost({ driver_id: "oktapod", model: "gpt-6-luna", cost_usd_micros: 5_000_000 })).toBe(5);
  expect(cost({ driver_id: "gatefox-flash-claude", model: "or-deepseek", cost_usd_micros: 900_000_000 })).toBeCloseTo(10 * 0.14 + 9 * 0.28 + 360 * 0.0028 + 30 * 0.175, 4);
});

test("puts calls to the self-hosted model in its own account, whichever agent made them", () => {
  const path = ledger([record("a", {}, [entry({ provider_id: "local:gatefox-qwen-codex", model: "qwen/qwen3.8-flash-next" }), entry()])], "mission.jsonl");
  expect(collectUsageLedger(path, "mission", 0).map((file) => [file.key, file.source, file.account])).toEqual([
    ["mission:a:azure-openai:qwen/qwen3.8-flash-next", "mission", "Local Qwen"], ["mission:a:azure-openai:gpt-6-luna", "mission", "azure:demo"],
  ]);
});

test("reads each ledger from its default place, and Mission Runtime's instead of its old store", () => {
  const home = tempDir("usage-ledger-home-"), before = process.env.SPENDWATCH_USAGE_LEDGERS, config = process.env.SPENDWATCH_CONFIG;
  mkdirSync(home, { recursive: true });
  process.env.SPENDWATCH_USAGE_LEDGERS = home;
  process.env.SPENDWATCH_CONFIG = join(home, "no-config.json");
  try {
    for (const name of ["mission", "azure", "oktapod"] as const) writeFileSync(defaultUsageLedger(name), JSON.stringify(record(name)) + "\n");
    const found = discover({ sinceMs: 0, agents: new Set(["mission", "azure", "oktapod", "probeport"]) });
    expect(found.map((status) => [status.id, status.present, status.files.length, status.note])).toEqual([
      ["mission", true, 1, undefined], ["probeport", false, 0, "ledger file not found"], ["azure", true, 1, undefined], ["oktapod", true, 1, undefined],
    ]);
  } finally {
    if (before === undefined) delete process.env.SPENDWATCH_USAGE_LEDGERS; else process.env.SPENDWATCH_USAGE_LEDGERS = before;
    if (config === undefined) delete process.env.SPENDWATCH_CONFIG; else process.env.SPENDWATCH_CONFIG = config;
  }
});

test("every ledger source has a readable name", () => {
  for (const source of LEDGER_SOURCES) expect(sourceLabel(`studio:${source}`)).not.toBe(`studio · ${source}`);
});
