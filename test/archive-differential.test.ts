import { describe, expect, test } from "bun:test";
import type { Report } from "../src/aggregate";
import { monthPeriod } from "../src/periods";
import { writeMonthlySpend } from "../src/spend-history";
import { referenceWriteMonthlySpend } from "./archive-reference-writer";
import { archiveContents, monthReport } from "./archive-write-fixtures";
import { tempDir } from "./tmp";
import { join } from "node:path";
import { Database } from "bun:sqlite";

// Random import sequences with a fixed seed. After every import, the archive the new writer keeps must hold exactly the
// rows the row-by-row reference writer keeps. Names include lone surrogates, which collide once stored; periods are
// shifted by time zone; updates land before, inside and after the 26 hours in which a time is still rewritten.

const HOUR = 3_600_000;
const SEEDS = [1, 2, 3, 4];
const STEPS = 60;
const MODELS = ["gpt-5.5", "x\ud800", "x\ud801", "x\ufffd"];
const SOURCES = ["studio:codex", "studio:claude", "macbook:codex"];


/** A seeded generator (mulberry32): the same seed always yields the same sequence. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function sequence(seed: number): Array<{ reports: Report[]; generatedAt: number }> {
  const next = random(seed);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!;
  const steps: Array<{ reports: Report[]; generatedAt: number }> = [];
  let clock = Date.UTC(2026, 7, 1);
  for (let step = 0; step < STEPS; step++) {
    clock += Math.floor(next() * 48) * HOUR;
    const reports: Report[] = [];
    let sharedMeasure: number | undefined;
    const count = 1 + Math.floor(next() * 4);
    for (let index = 0; index < count; index++) {
      const previous = reports[reports.length - 1];
      // A repeat offer of the same month and source, as when several files of one Mac are offered together: it often
      // carries the same day rows and measurement, and only its call count differs, so the two reads compare as fuller or thinner.
      if (previous && next() < 0.4) {
        const calls = 5 + Math.floor(next() * 8);
        const routed = previous.routedCalls ?? 0;
        reports.push({ ...previous, apiCalls: calls, observedCalls: calls - (next() < 0.3 ? 1 : 0),
          ...(routed > 0 && next() < 0.7 ? {} : { ledger: undefined, routedCalls: undefined }) });
        continue;
      }
      const month = pick(["2026-07", "2026-08"]);
      const source = pick(SOURCES);
      const base = monthPeriod(month);
      // Zones end the same month at different instants: shift the period by a whole offset.
      const shift = (Math.floor(next() * 27) - 12) * HOUR;
      const period = { ...base, from: base.from + shift, to: base.to + shift };
      const days = Array.from({ length: 6 }, (_, day) => `${month}-${String(day * 4 + 1).padStart(2, "0")}`);
      const rows: Array<{ day: string; model: string; tokens: number }> = [];
      for (const day of days) for (const model of MODELS) {
        if (next() < 0.45) rows.push({ day, model, tokens: 1 + Math.floor(next() * 900) });
      }
      if (!rows.length) rows.push({ day: days[0]!, model: "gpt-5.5", tokens: 1 });
      const totalTokens = rows.reduce((sum, row) => sum + row.tokens, 0);
      const calls = 5 + Math.floor(next() * 8);
      const routed = next() < 0.3 ? Math.floor(next() * 4) : 0;
      const measuredAt = base.to + pick([-HOUR, HOUR, 30 * HOUR, 60 * HOUR]);
      reports.push({
        ...monthReport(month, source),
        period, source,
        totalTokens, totalCost: totalTokens / 1_000_000,
        apiCalls: calls, observedCalls: calls - (next() < 0.2 ? 1 : 0), sessions: 2,
        ...(routed > 0 ? { ledger: true, routedCalls: routed } : {}),
        sinceTs: period.from,
        tokenDays: { timeZone: pick(["UTC", "Europe/Belgrade"]), measuredAt, rows },
        projects: next() < 0.5 ? [{ project: pick(["alpha", "x\ud800", "x\ufffd"]), tokens: totalTokens, cost: 0.1 }] : [],
      });
    }
    steps.push({ reports, generatedAt: clock });
  }
  return steps;
}

function contentsOf(path: string) {
  const db = new Database(path, { readonly: true, create: false });
  try { return archiveContents((table) => db.query<Record<string, unknown>, []>(`SELECT * FROM ${table}`).all()); }
  finally { db.close(); }
}

describe("archive writer against the row-by-row reference", () => {
  for (const seed of SEEDS) {
    test(`seed ${seed}: the archive matches the reference after every import`, () => {
      const root = tempDir("spendwatch-differential-");
      const current = join(root, "current.db"), reference = join(root, "reference.db");
      sequence(seed).forEach((step, index) => {
        writeMonthlySpend(current, step.reports, { generatedAt: step.generatedAt });
        referenceWriteMonthlySpend(reference, step.reports, { generatedAt: step.generatedAt });
        expect({ step: index, contents: contentsOf(current) }).toEqual({ step: index, contents: contentsOf(reference) });
      });
    });
  }
});
