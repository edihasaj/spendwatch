import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Report } from "../src/aggregate";
import { collectLocalCapacity, defaultLocalCapacityDeps } from "../src/local-capacity-current";
import { collectorSetting } from "../src/collector-settings";
import { tempDir } from "./tmp";

const TOKEN = "test-token-not-real";
const PUBLIC_FARM = "http://203.0.113.10:4000/v1/capacity";

function report(inTok: number): Report {
  return {
    source: "x", totalCost: 0, totalTokens: inTok,
    models: [{ model: "qwen3.8-flash-next", calls: 1, inTok, outTok: 0, cacheReadTok: 0, cacheWriteTok: 0, cost: 0 }],
  } as unknown as Report;
}

/** A home directory with an optional source file and an optional farm token. */
function home({ sourceEnv, token }: { sourceEnv?: string; token?: string }): string {
  const directory = tempDir("farm-setting-home-");
  if (sourceEnv !== undefined) {
    mkdirSync(join(directory, ".config", "spendwatch"), { recursive: true });
    writeFileSync(join(directory, ".config", "spendwatch", "source.env"), sourceEnv);
  }
  if (token !== undefined) {
    mkdirSync(join(directory, ".local", "state", "dgx-qwen"), { recursive: true });
    writeFileSync(join(directory, ".local", "state", "dgx-qwen", "token"), `${token}\n`);
  }
  return directory;
}

/** The real default farm path, with only the transcript report and the clock standing in. */
async function cardWithDefaults(options: { env?: NodeJS.ProcessEnv; home: string }): Promise<{ rows: any[]; notes: string[] }> {
  const notes: string[] = [];
  const base = defaultLocalCapacityDeps({ env: options.env ?? {}, home: options.home, note: (line) => notes.push(line) });
  const rows = await collectLocalCapacity(["qwen"], { ...base, now: Date.now(), reports: (days) => [report(days === 1 ? 7 : 70)] }) as any[];
  return { rows, notes };
}

describe("the farm router setting", () => {
  test("the environment names the URL first, then the collectors' source file", () => {
    const directory = home({ sourceEnv: "SPENDWATCH_FARM_CAPACITY_URL=http://file.example.test:4000/v1/capacity\n" });
    expect(collectorSetting("SPENDWATCH_FARM_CAPACITY_URL", { env: { SPENDWATCH_FARM_CAPACITY_URL: " http://env.example.test/ " }, home: directory }))
      .toBe("http://env.example.test/");
    expect(collectorSetting("SPENDWATCH_FARM_CAPACITY_URL", { env: {}, home: directory }))
      .toBe("http://file.example.test:4000/v1/capacity");
  });

  test("a missing setting names nothing", () => {
    expect(collectorSetting("SPENDWATCH_FARM_CAPACITY_URL", { env: {}, home: home({}) })).toBeUndefined();
    expect(collectorSetting("SPENDWATCH_FARM_CAPACITY_URL", { env: { SPENDWATCH_FARM_CAPACITY_URL: "  " }, home: home({}) })).toBeUndefined();
  });

  test("without the setting the farm line is skipped with one clear status, and the card keeps its figures", async () => {
    const { rows, notes } = await cardWithDefaults({ home: home({ token: TOKEN }) });
    expect(rows).toHaveLength(1);
    expect(rows[0].local.farm).toBeUndefined();
    expect(rows[0].spend).toMatchObject({ recentTokens: 7, monthTokens: 70 });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("qwen capacity farm skipped");
    expect(notes[0]).toContain("SPENDWATCH_FARM_CAPACITY_URL is not set");
    expect(notes[0]).not.toContain(TOKEN);
  });

  test("a setting in the source file is used, and a public address in it is refused with no request", async () => {
    const { rows, notes } = await cardWithDefaults({
      home: home({ sourceEnv: `SPENDWATCH_FARM_CAPACITY_URL=${PUBLIC_FARM}\n`, token: TOKEN }),
    });
    expect(rows[0].local.farm).toBeUndefined();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("qwen capacity farm refused");
    expect(notes.join("\n")).not.toContain(TOKEN);
    expect(notes.join("\n")).not.toContain("203.0.113.10");
  });

  test("without a token file the farm is not asked, so no refusal is needed", async () => {
    const { rows, notes } = await cardWithDefaults({
      env: { SPENDWATCH_FARM_CAPACITY_URL: PUBLIC_FARM },
      home: home({}),
    });
    expect(rows[0].local.farm).toBeUndefined();
    expect(notes).toEqual([]);
  });
});
