// Regression: a month holding both a Gemini CLI session and Antigravity (`agy`) events must
// archive as two stable per-source reports (`gemini`, `antigravity`), never one unstable `all`.
// The archive keys spend_month by month+source and never deletes rows, so a label that changed
// from `antigravity` to `all` when a Gemini CLI call appeared stored the same calls twice.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build, reportsByPeriod } from "../src/build";
import { monthPeriod } from "../src/periods";
import { tempDir } from "./tmp";
import { genBlob, makeStore, trajBlob } from "./antigravity-store-fixture";

const saved = { config: process.env.SPENDWATCH_CONFIG };
afterEach(() => {
  if (saved.config === undefined) delete process.env.SPENDWATCH_CONFIG;
  else process.env.SPENDWATCH_CONFIG = saved.config;
});

const DEC = monthPeriod("2026-12");
const AT = new Date(2026, 11, 15, 10, 0, 0).getTime();
const iso = (ms: number) => new Date(ms).toISOString();
const line = (value: unknown) => JSON.stringify(value) + "\n";

function geminiRoot(): string {
  const root = tempDir("spendwatch-split-gemini-");
  const chats = join(root, "tmp", "alpha", "chats");
  mkdirSync(chats, { recursive: true });
  writeFileSync(join(root, "projects.json"), JSON.stringify({ projects: { "/Users/edi/Projects/alpha": "alpha" } }));
  writeFileSync(join(chats, "session-2026-12-15T10-00-ab12cd34.jsonl"),
    line({ sessionId: "s-1", projectHash: "x", startTime: iso(AT), kind: "main" })
    + line({ id: "g1", timestamp: iso(AT), type: "gemini", content: "done", model: "gemini-3.1-pro-preview",
      tokens: { input: 1000, output: 50, cached: 0, thoughts: 0, tool: 0, total: 1050 } }));
  return root;
}

function antigravityRoot(): string {
  const base = tempDir("spendwatch-split-agy-");
  const dir = join(base, ".gemini", "antigravity-cli", "conversations");
  mkdirSync(dir, { recursive: true });
  makeStore(join(dir, "cascade-1.db"), {
    gens: [{ idx: 0, blob: genBlob({ id: "d", model: "gemini-4-neon", input: 40, output: 6 }) }],
    steps: [{ gen: "d", sec: Math.floor(AT / 1000) }],
    traj: trajBlob({ workspace: "/Users/edi/Projects/alpha", createdSec: Math.floor(AT / 1000) }),
  });
  return base;
}

function monthlyReports(roots: Array<[string, string]>, agents: string[]) {
  const config = join(tempDir("spendwatch-split-config-"), "config.json");
  writeFileSync(config, JSON.stringify(roots.map(([agent, path]) => ({ agent, path }))));
  process.env.SPENDWATCH_CONFIG = config;
  const options = { agents: new Set(agents), top: 5 };
  const built = build(options, [DEC]);
  return [...reportsByPeriod(built, options).values()].flat().filter((r) => r.apiCalls > 0);
}

describe("Gemini CLI and Antigravity archive as separate sources", () => {
  test("a month with both produces gemini and antigravity reports, never all", () => {
    const rows = monthlyReports([["gemini", geminiRoot()], ["antigravity", antigravityRoot()]], ["gemini", "antigravity"]);
    expect(rows.map((r) => r.source).sort()).toEqual(["antigravity", "gemini"]);
    expect(rows.every((r) => r.apiCalls === 1)).toBe(true);
  });

  test("an Antigravity-only month keeps the same antigravity label", () => {
    const rows = monthlyReports([["antigravity", antigravityRoot()]], ["antigravity"]);
    expect(rows.map((r) => r.source)).toEqual(["antigravity"]);
    expect(rows[0]!.apiCalls).toBe(1);
  });
});
