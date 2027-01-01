import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Aggregator } from "../src/aggregate";
import { renderHtml } from "../src/html";
import { labelReports, sourceLabel } from "../src/reports";
import { IncrementalReader } from "../src/scan";
import { discover } from "../src/sources";
import { tempDir } from "./tmp";

const ROOT = join(import.meta.dir, "..");
// The ledger timestamp selects the rate. Use mid-month UTC so every local calendar agrees.
const DECEMBER = "2026-12-20T12:00:00.000Z";
const id = (n: number) => `f47ac10b-58cc-4372-a567-${n.toString().padStart(12, "0")}-8c00200c9a66`;

/** Threadvoice's ledger (OpenAI TTS, ElevenLabs, Google Cloud STT) and the Wieldr server's (Gemini, OpenAI STT), with one malformed, one failed and one duplicated line. */
function world(ts = DECEMBER): { config: string } {
  const month = ts.slice(0, 7);
  const dir = tempDir("spendwatch-app-speech-");
  const tv = join(dir, "threadvoice");
  const wd = join(dir, "wieldr");
  mkdirSync(tv);
  mkdirSync(wd);
  const line = (o: Record<string, unknown>) => JSON.stringify({ usage_version: "speech-usage.v1", ts, ok: true, ...o });
  writeFileSync(join(tv, `speech-usage-${month}.jsonl`), [
    line({ id: id(1), app: "threadvoice", client: "mac", provider: "openai", model: "gpt-4o-mini-tts", operation: "tts", voice: "alloy", characters: 88, audio_seconds: 5.71 }),
    line({ id: id(2), app: "threadvoice", client: "mac", provider: "elevenlabs", model: "eleven_multilingual_v2", operation: "tts", characters: 10_000, provider_usage: { character_cost: 11 } }),
    line({ id: id(3), app: "threadvoice", client: "mac", provider: "google-cloud", model: "google-speech-v2", operation: "stt", provider_usage: { totalBilledDuration_seconds: 120 } }),
    "this line is not json {{",
    line({ app: "threadvoice", provider: "openai", model: "tts-1", operation: "tts", characters: 10 }), // no id: malformed
    line({ id: id(4), app: "threadvoice", provider: "openai", model: "tts-1", operation: "tts", characters: 500, ok: false, status: 500 }), // failed: no cost, no call
  ].join("\n") + "\n");
  writeFileSync(join(wd, `speech-usage-${month}.jsonl`), [
    line({ id: id(5), app: "wieldr", client: "server", provider: "gemini", model: "gemini-3.8-flash-tts", operation: "tts", voice: "Kore", characters: 88, audio_seconds: 5.71, provider_usage: { total_tokens: 164, total_input_tokens: 21, input_tokens_by_modality_TEXT: 21, total_output_tokens: 143, output_tokens_by_modality_AUDIO: 143, total_cached_tokens: 0, total_thought_tokens: 30 } }),
    line({ id: id(6), app: "wieldr", client: "server", provider: "openai", model: "gpt-4o-transcribe", operation: "stt", provider_usage: { input_tokens: 1500, output_tokens: 200, total_tokens: 1700, input_token_details_audio_tokens: 1000, input_token_details_text_tokens: 500 } }),
    line({ id: id(7), app: "wieldr", client: "server", provider: "gemini", model: "gemini-transcribe-live-1", operation: "stt", provider_usage: { promptTokenCount: 500, candidatesTokenCount: 50 } }), // unpriced
    line({ id: id(5), app: "wieldr", client: "server", provider: "gemini", model: "gemini-3.8-flash-tts", operation: "tts", voice: "Kore", characters: 88, audio_seconds: 5.71, provider_usage: { total_tokens: 164, total_input_tokens: 21, input_tokens_by_modality_TEXT: 21, total_output_tokens: 143, output_tokens_by_modality_AUDIO: 143, total_cached_tokens: 0, total_thought_tokens: 30 } }), // same line re-appended: counted once
  ].join("\n") + "\n");
  const config = join(dir, "config.json");
  writeFileSync(config, JSON.stringify([
    { agent: "threadvoice", path: tv },
    { agent: "wieldr", path: wd },
  ]));
  return { config };
}

function withConfig<T>(config: string, run: () => T): T {
  const previous = process.env.SPENDWATCH_CONFIG;
  process.env.SPENDWATCH_CONFIG = config;
  try { return run(); } finally { if (previous === undefined) delete process.env.SPENDWATCH_CONFIG; else process.env.SPENDWATCH_CONFIG = previous; }
}

const APPS = new Set(["threadvoice", "wieldr"]);

// threadvoice: 0.0014407 (tts estimate) + 0.8 (ElevenLabs) + 0.032 (Cloud STT) = 0.8334407
// Wieldr includes 0.00925 for transcription plus TTS at the rate on the ledger date.
// wieldr tokens: (21+143) + (1500+200) + (500+50) = 2414
const TV_COST = 0.8334407;
const WD_DECEMBER_COST = 0.00925 + 0.0012975;
const WD_JANUARY_COST = 0.00925 + 0.002595;
const WD_TOKENS = 2414;

describe("app speech sources", () => {
  test("are discovered from config roots alone and count every valid line once however often the ledger is read", () => {
    const { config } = world();
    withConfig(config, () => {
      const statuses = discover({ sinceMs: 0 }).filter((s) => APPS.has(s.id));
      expect(statuses.map((s) => [s.id, s.present, s.files.length])).toEqual([["threadvoice", true, 3], ["wieldr", true, 3]]);
      for (const [status, calls, cost, tokens] of [[statuses[0], 3, TV_COST, 0], [statuses[1], 3, WD_DECEMBER_COST, WD_TOKENS]] as const) {
        const agg = new Aggregator(); const reader = new IncrementalReader(agg);
        for (let round = 0; round < 3; round++) {
          const found = discover({ sinceMs: 0 }).find((s) => s.id === status.id)!;
          for (const file of found.files) { reader.poll(file); reader.flush(file); }
        }
        const report = agg.report(10);
        expect([report.source, report.apiCalls, report.sessions]).toEqual([status.id, calls, 1]);
        expect(report.totalTokens).toBe(tokens);
        expect(report.totalCost).toBeCloseTo(cost, 10);
      }
    });
  });

  test("skips malformed and failed lines, dedupes by id, and prices the Gemini TTS line from its reported tokens", () => {
    const { config } = world();
    withConfig(config, () => {
      const agg = new Aggregator(); const reader = new IncrementalReader(agg);
      const found = discover({ sinceMs: 0 }).find((s) => s.id === "wieldr")!;
      for (const file of found.files) { reader.poll(file); reader.flush(file); }
      const report = agg.report(10);
      // id(5) appears twice on disk and id(7) is unpriced but still a call: three calls, no fourth.
      expect(report.apiCalls).toBe(3);
      expect(report.models.map((m) => m.model).sort()).toEqual(["gemini-3.8-flash-tts", "gemini-transcribe-live-1 (unpriced)", "gpt-4o-transcribe"]);
      const unpriced = report.models.find((m) => m.model.endsWith("(unpriced)"))!;
      expect(unpriced.unpricedCalls).toBe(1);
      expect(unpriced.cost).toBe(0);
    });
  });

  test("needs a config root, and a missing ledger directory says so", () => {
    const dir = tempDir("spendwatch-app-speech-");
    const none = join(dir, "config.json");
    writeFileSync(none, JSON.stringify([{ agent: "wieldr", path: join(dir, "nowhere") }]));
    withConfig(none, () => {
      // Left out of a default report; asked for by name without any root, it says what is missing.
      const empty = join(dir, "empty.json");
      writeFileSync(empty, JSON.stringify([{ agent: "mission", path: join(dir, "none.sqlite") }]));
      withConfig(empty, () => {
        expect(discover({ sinceMs: 0 }).some((s) => APPS.has(s.id))).toBe(false);
        expect(discover({ sinceMs: 0, agents: new Set(["wieldr"]) })).toEqual([
          { id: "wieldr", present: false, parseable: false, note: "needs a wieldr root in the config", files: [] },
        ]);
        expect(discover({ sinceMs: 0, agents: new Set(["threadvoice"]) })).toEqual([
          { id: "threadvoice", present: false, parseable: false, note: "needs a threadvoice root in the config", files: [] },
        ]);
      });
      withConfig(none, () => {
        expect(discover({ sinceMs: 0, agents: new Set(["wieldr"]) }).map((s) => [s.id, s.present, s.note])).toEqual([["wieldr", false, "ledger directory not found"]]);
      });
    });
  });

  test("are read from each app's default ledger directory when no config file exists", () => {
    const { config } = world();
    const roots = JSON.parse(readFileSync(config, "utf8")) as { agent: string; path: string }[];
    const home = tempDir("spendwatch-app-speech-home-");
    const saved = { HOME: process.env.HOME, cfg: process.env.SPENDWATCH_CONFIG, tv: process.env.THREADVOICE_SPEECH_USAGE_DIR,
      wd: process.env.MISSION_RUNTIME_SPEECH_USAGE_DIR, db: process.env.MISSION_RUNTIME_DB_PATH };
    const restore = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
    try {
      process.env.HOME = home;
      process.env.SPENDWATCH_CONFIG = join(home, "no-config.json");
      delete process.env.MISSION_RUNTIME_DB_PATH;
      process.env.THREADVOICE_SPEECH_USAGE_DIR = roots.find((r) => r.agent === "threadvoice")!.path;
      process.env.MISSION_RUNTIME_SPEECH_USAGE_DIR = roots.find((r) => r.agent === "wieldr")!.path;
      // Only the two app sources are asked for, so this Mac's own agent archives are never scanned.
      const found = discover({ sinceMs: 0, agents: APPS });
      expect(found.map((s) => [s.id, s.present]).sort()).toEqual([["threadvoice", true], ["wieldr", true]]);
      expect(found.every((s) => s.files.length > 0)).toBe(true);

      // Asked for by name, a ledger that was never written or is switched off says so.
      process.env.MISSION_RUNTIME_SPEECH_USAGE_DIR = "off";
      process.env.THREADVOICE_SPEECH_USAGE_DIR = join(home, "never-written");
      expect(discover({ sinceMs: 0, agents: APPS }).map((s) => [s.id, s.present, s.note]).sort()).toEqual([
        ["threadvoice", false, "ledger directory not found"],
        ["wieldr", false, "needs a wieldr root in the config"],
      ]);
    } finally {
      restore("HOME", saved.HOME); restore("SPENDWATCH_CONFIG", saved.cfg); restore("THREADVOICE_SPEECH_USAGE_DIR", saved.tv);
      restore("MISSION_RUNTIME_SPEECH_USAGE_DIR", saved.wd); restore("MISSION_RUNTIME_DB_PATH", saved.db);
    }
  });

  for (const [ts, expectedCost] of [
    [DECEMBER, WD_DECEMBER_COST],
    ["2027-01-12T12:00:00.000Z", WD_JANUARY_COST],
  ] as const) {
    test(`report --json lists each app with the ledger totals for ${ts.slice(0, 7)}`, () => {
      const { config } = world(ts);
      const out = Bun.spawnSync(["bun", join(ROOT, "src", "cli.ts"), "report", "--month", ts.slice(0, 7), "--json"], {
        cwd: ROOT, env: { ...process.env, SPENDWATCH_CONFIG: config },
      });
      expect(out.exitCode).toBe(0);
      const rows = JSON.parse(out.stdout.toString()) as Array<{ source: string; apiCalls: number; sessions: number; totalTokens: number; totalCost: number; projects: Array<{ project: string }> }>;
      const ours = rows.filter((r) => APPS.has(r.source));
      expect(ours.map((r) => [r.source, r.apiCalls, r.sessions, r.totalTokens])).toEqual([
        ["threadvoice", 3, 1, 0], ["wieldr", 3, 1, WD_TOKENS],
      ]);
      expect(ours[0].totalCost).toBeCloseTo(TV_COST, 10);
      expect(ours[1].totalCost).toBeCloseTo(expectedCost, 10);
      expect(ours.map((r) => r.projects.map((p) => p.project))).toEqual([["threadvoice"], ["wieldr"]]);
    });
  }

  test("are labelled for people and get their own HTML tab, with unpriced models shown as unavailable", () => {
    expect(sourceLabel("studio:wieldr")).toBe("studio · Wieldr");
    expect(sourceLabel("threadvoice")).toBe("Threadvoice");
    const { config } = world();
    withConfig(config, () => {
      const reports = discover({ sinceMs: 0 }).filter((s) => APPS.has(s.id)).map((status) => {
        const agg = new Aggregator(); const reader = new IncrementalReader(agg);
        for (const file of status.files) { reader.poll(file); reader.flush(file); }
        return agg.report(10);
      });
      const html = renderHtml(labelReports(reports, "studio"), { generatedAt: 1, days: 30 });
      expect(html).toContain("studio · Wieldr");
      expect(html).toContain("studio · Threadvoice");
      expect(html).toContain("gemini-transcribe-live-1 (unpriced)");
      expect(html).toContain('<span class="v">unavailable</span>');
    });
  });
});
