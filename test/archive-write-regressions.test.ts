import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Report } from "../src/aggregate";
import { ArchiveSnapshot } from "../src/archive-state";
import { loadMonthlySpend, writeMonthlySpend } from "../src/spend-history";
import { monthPeriod } from "../src/periods";
import { validDailyBuckets } from "../src/token-days";
import { tempDir } from "./tmp";
import { monthReport } from "./archive-write-fixtures";

const HOUR = 3_600_000, DAY = 24 * HOUR;

function dbPath(): string {
  return join(tempDir("spendwatch-regressions-"), "spendwatch.db");
}

function storedDay(path: string, source: string, day: string, model: string): number | undefined {
  const db = new Database(path, { readonly: true, create: false });
  try {
    return db.query<{ tokens: number }, [string, string, string]>(
      "SELECT tokens FROM spend_token_day WHERE source = ? AND day = ? AND model = ?",
    ).get(source, day, model)?.tokens;
  } finally { db.close(); }
}

/** A month read for one source with a single day row under `model`, so the day can be followed by name. */
function oneDay(month: string, source: string, calls: number, measuredAt: number, model: string): Report {
  const base = monthReport(month, source, { calls, measuredAt });
  const tokens = 20_000;
  return { ...base, totalTokens: tokens, totalCost: tokens / 1_000_000,
    tokenDays: { timeZone: "UTC", measuredAt, rows: [{ day: `${month}-05`, model, tokens }] } };
}

describe("archive write regressions", () => {
  test("a lone surrogate in a model name keeps its day row when one run offers the month twice", () => {
    const path = dbPath();
    writeMonthlySpend(path, [oneDay("2026-10", "studio:codex", 10, 1, "x\ud800")], { generatedAt: 1 });
    // Both offers carry the same new measurement: the thinner one first, then the full read.
    writeMonthlySpend(path, [oneDay("2026-10", "studio:codex", 9, 2, "x\ud800"), oneDay("2026-10", "studio:codex", 10, 2, "x\ud800")],
      { generatedAt: 2 });

    // Stored as the database stores it: the lone surrogate becomes U+FFFD.
    expect(storedDay(path, "studio:codex", "2026-10-05", "x\ufffd")).toBe(20_000);
  });

  test("a closed month's completeness survives an identical re-import, so a later no-ledger read in another zone cannot replace it", () => {
    const path = dbPath();
    // Belgrade (UTC+2 in August) closes August at 2026-08-31 22:00 UTC; Los Angeles (UTC-7) closes it at 2026-09-01 07:00 UTC.
    const belgrade = { ...monthPeriod("2026-08"), from: Date.UTC(2026, 6, 31, 22), to: Date.UTC(2026, 7, 31, 22) };
    const losAngeles = { ...monthPeriod("2026-08"), from: Date.UTC(2026, 7, 1, 7), to: Date.UTC(2026, 8, 1, 7) };
    const routed = (source: string, calls: number, routedCalls: number, period: typeof belgrade): Report => ({
      ...monthReport("2026-08", source, { calls }), period, sinceTs: period.from,
      observedCalls: calls, ledger: true, routedCalls, tokenDays: undefined,
    });
    const unrouted = (source: string, calls: number, period: typeof belgrade): Report => ({
      ...monthReport("2026-08", source, { calls }), period, sinceTs: period.from, observedCalls: calls, tokenDays: undefined,
    });
    const belgradeReports = [routed("studio:codex", 5, 9, belgrade), routed("studio:claude", 10, 9, belgrade)];

    // 30 minutes after Belgrade closed August, the Mac reads its ledger.
    writeMonthlySpend(path, belgradeReports, { generatedAt: Date.UTC(2026, 7, 31, 22, 30) });
    // After Los Angeles closed it too, the same files are imported again: nothing changes, but the closing is recorded.
    writeMonthlySpend(path, belgradeReports, { generatedAt: Date.UTC(2026, 8, 1, 8) });
    // The Mac now reads August in Los Angeles time without the ledger: the stored read saw the month end, so it stays.
    const later = writeMonthlySpend(path, [unrouted("studio:codex", 14, losAngeles), unrouted("studio:claude", 9, losAngeles)],
      { generatedAt: Date.UTC(2026, 8, 1, 9) });

    expect(later.rows).toBe(0);
    expect(loadMonthlySpend(path)[0]!.calls).toBe(15);
  });

  test("an unknown time zone throws only where the day rows would be written", () => {
    const path = dbPath();
    const withdrawn = (calls: number, routedCalls: number, ledger: boolean, zone: string): Report => ({
      ...monthReport("2026-10", "studio:codex", { calls }), observedCalls: calls, sinceTs: monthPeriod("2026-10").from,
      ...(ledger ? { ledger: true, routedCalls } : {}),
      tokenDays: { timeZone: zone, measuredAt: monthPeriod("2026-10").from + HOUR, rows: [{ day: "2026-10-05", model: "gpt-5.5", tokens: 20_000 }] },
      totalTokens: 20_000,
    });
    // A routed read recorded far in the future: no later read may replace it, so the next read is set aside as a placement.
    writeMonthlySpend(path, [{ ...withdrawn(900, 5, true, "UTC"), period: monthPeriod("2026-10") }], { generatedAt: Date.UTC(2040, 0, 1) });
    // Fewer routed calls, so the stored month keeps its totals: the read's days would never be written, so its zone is irrelevant.
    expect(() => writeMonthlySpend(path, [withdrawn(950, 0, false, "Not/AZone")], { generatedAt: 2 })).not.toThrow();
    expect(loadMonthlySpend(path)[0]!.calls).toBe(900);

    // A read whose days would be written, in an unknown zone, still throws as it always has.
    expect(() => writeMonthlySpend(dbPath(), [withdrawn(900, 0, false, "Not/AZone")], { generatedAt: 1 })).toThrow(RangeError);
  });

  test("report JSON and projects are read only for entries that can still match, and only for their own month and source", () => {
    const path = dbPath();
    const stored = (source: string, measuredAt: number): Report => oneDay("2026-10", source, 10, measuredAt, "gpt-5.5");
    writeMonthlySpend(path, [stored("studio:codex", 1_000), stored("studio:claude", 1_000)], { generatedAt: Date.UTC(2040, 0, 1) });

    const raw = new Database(path, { readonly: true, create: false });
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    // The same database, with every statement's bound values recorded.
    const recording = {
      query: (sql: string) => {
        const statement = raw.query<Record<string, unknown>, never[]>(sql);
        return { all: (...params: never[]) => { queries.push({ sql, params }); return statement.all(...params); } };
      },
    } as unknown as Database;
    try {
      const entries = [
        // Codex: a newer measurement than the stored one, so the stored JSON cannot match and must not be read.
        { report: stored("studio:codex", 2_000), source: "studio:codex", daily: validDailyBuckets(stored("studio:codex", 2_000)) },
        // Claude: the stored measurement, which can match.
        { report: stored("studio:claude", 1_000), source: "studio:claude", daily: validDailyBuckets(stored("studio:claude", 1_000)) },
        // Copilot: no day detail, which can match whatever its days.
        { report: monthReport("2026-10", "studio:copilot"), source: "studio:copilot", daily: undefined },
      ];
      const snapshot = ArchiveSnapshot.before(recording, ["2026-10"]);
      snapshot.loadWritten(recording, entries);
      const jsonQueries = queries.filter((query) => query.sql.includes("report_json"));
      const loaded = jsonQueries.flatMap((query) => query.params);

      expect(loaded).toContain("studio:claude");
      expect(loaded).toContain("studio:copilot");
      expect(loaded).not.toContain("studio:codex");
      expect(snapshot.reportJson.has(JSON.stringify(["2026-10", "studio:codex"]))).toBe(false);
    } finally { raw.close(); }
  });
});
