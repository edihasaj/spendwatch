// Month reports shaped like a full read (one daily row per day and model) and the archive dump the write-path tests compare.
import type { Report } from "../src/aggregate";
import { monthPeriod } from "../src/periods";

export const DAY_MS = 86_400_000;
export const MODELS = ["gpt-5.5", "gpt-5.4", "claude-opus", "claude-sonnet", "gemini-pro", "gemini-flash", "copilot-x", "local-qwen"];

export interface MonthOptions {
  calls?: number;
  /** Multiplies every token figure, so a changed machine has different numbers in every row. */
  scale?: number;
  measuredAt?: number;
  projects?: Array<{ project: string; tokens: number; cost: number }>;
  /** Days (YYYY-MM-DD) the read did not see, as rotated transcripts leave them out. */
  missingDays?: string[];
}

function daysIn(month: string): number {
  const [year, monthNumber] = month.split("-").map(Number);
  return new Date(Date.UTC(year!, monthNumber!, 0)).getUTCDate();
}

/** A month report whose daily detail has a row per day and model and adds up to its total, as a full read does. */
export function monthReport(month: string, source: string, options: MonthOptions = {}): Report {
  const period = monthPeriod(month);
  const missing = new Set(options.missingDays ?? []);
  const scale = options.scale ?? 1;
  const rows: Array<{ day: string; model: string; tokens: number }> = [];
  for (let day = 1; day <= daysIn(month); day++) {
    const key = `${month}-${String(day).padStart(2, "0")}`;
    if (missing.has(key)) continue;
    MODELS.forEach((model, index) => rows.push({
      day: key, model, tokens: Math.round((((day * 97 + index * 31) % 5000) + 1000) * scale),
    }));
  }
  const totalTokens = rows.reduce((sum, row) => sum + row.tokens, 0);
  return {
    period,
    totalTokens,
    totalCost: totalTokens / 1_000_000,
    apiCalls: options.calls ?? 900,
    sessions: 3,
    tools: [], bash: [], deep: [], targets: [], prompts: [], models: [], accounts: [],
    projects: options.projects ?? [],
    source,
    sinceTs: period.from,
    tokenDays: { timeZone: "UTC", measuredAt: options.measuredAt ?? period.from + 3_600_000, rows },
  };
}

export const ARCHIVE_TABLES = ["spend_report", "spend_month", "spend_month_project", "spend_token_day", "spend_token_capture"] as const;

/**
 * Every stored row of the write path, as sorted JSON text, without `updated_at`: that column records when a row was
 * written, which is exactly what the write path is allowed to skip. Everything a reader shows is compared.
 */
export function archiveContents(rowsOf: (table: string) => Array<Record<string, unknown>>): Record<string, string[]> {
  const contents: Record<string, string[]> = {};
  for (const table of ARCHIVE_TABLES) {
    contents[table] = rowsOf(table)
      .map(({ updated_at: _written, ...row }) => JSON.stringify(
        Object.fromEntries(Object.entries(row).sort(([a], [b]) => a.localeCompare(b))),
        (_key, value) => (typeof value === "bigint" ? Number(value) : value)))
      .sort();
  }
  return contents;
}
