import type {Database} from "bun:sqlite";
import type {Report} from "./aggregate";
import {batches} from "./archive-batch";

export interface TokenDays {
  timeZone: string;
  measuredAt: number;
  rows: Array<{day: string; model: string; tokens: number}>;
  /**
   * Optional per-call account evidence. This intentionally lives beside the
   * day/model total in the report JSON: old archives stay readable and no new
   * database table is needed.
   */
  accountRows?: Array<{day: string; model: string; account: string; tokens: number}>;
}

/** Calendar buckets of deduplicated provider usage, never prompt-size estimates. */
export class TokenDayAccumulator {
  private rows = new Map<string, {day: string; model: string; tokens: number}>();
  private accountRows = new Map<string, {day: string; model: string; account: string; tokens: number}>();
  private format: Intl.DateTimeFormat;
  constructor(private timeZone = process.env.SPENDWATCH_TOKEN_TIME_ZONE || Intl.DateTimeFormat().resolvedOptions().timeZone) {
    this.format = new Intl.DateTimeFormat("en-CA", {timeZone, year: "numeric", month: "2-digit", day: "2-digit"});
  }
  add(ts: number, model: string, tokens: number, account = "Unknown account"): void {
    if (!Number.isFinite(ts) || ts <= 0 || !Number.isSafeInteger(tokens) || tokens < 0) return;
    const parts = this.format.formatToParts(ts);
    const part = (type: string) => parts.find(p => p.type === type)!.value;
    const day = `${part("year")}-${part("month")}-${part("day")}`;
    const key = JSON.stringify([day, model]);
    const row = this.rows.get(key) || {day, model, tokens: 0};
    row.tokens += tokens;
    this.rows.set(key, row);
    const accountName = typeof account === "string" && account.trim() ? account : "Unknown account";
    const accountKey = JSON.stringify([day, model, accountName]);
    const accountRow = this.accountRows.get(accountKey) || {day, model, account: accountName, tokens: 0};
    accountRow.tokens += tokens;
    this.accountRows.set(accountKey, accountRow);
  }
  snapshot(measuredAt = Date.now()): TokenDays {
    return {
      timeZone: this.timeZone,
      measuredAt,
      rows: [...this.rows.values()].sort((a, b) => a.day.localeCompare(b.day) || a.model.localeCompare(b.model)),
      accountRows: [...this.accountRows.values()].sort((a, b) =>
        a.day.localeCompare(b.day) || a.model.localeCompare(b.model) || a.account.localeCompare(b.account)),
    };
  }
}


/** One day bucket of a report: the tokens of one model on one calendar day in the report's time zone. */
export interface DayBucket { day: string; model: string; tokens: number }

/** A stored day row, with the measurement time that wrote it. */
export interface StoredDay extends DayBucket { measuredAt: number }

/** The stored rows of one archive source and time zone, keyed by `dayKey`. */
export type DayStore = Map<string, StoredDay>;

/** A report's day buckets, validated and in the names the database stores: they add up to its total and no two repeat. */
export interface DailyBuckets { timeZone: string; measuredAt: number; rows: DayBucket[] }

/** Rows to remove, then rows to write. A write is final: it carries the value the row must hold. */
export interface DayPlan { remove: StoredDay[]; write: StoredDay[] }

export const dayKey = (day: string, model: string): string => JSON.stringify([day, model]);

const dayFormat = (timeZone: string) => new Intl.DateTimeFormat("en-CA", {timeZone});

/**
 * The buckets the archive writes for this report, or undefined when it writes none. Missing timestamps are not
 * measured zero, so a report whose buckets do not add up to its total writes no days at all. "zone" means the time
 * zone is unknown: the old writer threw only when it came to write these days, so the caller decides when that is.
 */
export function dailyBuckets(report: Report): DailyBuckets | undefined | "zone" {
  const daily = report.tokenDays;
  if (!daily || !Number.isSafeInteger(daily.measuredAt) || daily.measuredAt <= 0) return undefined;
  try { dayFormat(daily.timeZone).format(daily.measuredAt); } catch { return "zone"; }
  // Repeats are judged on the names as the report wrote them, as the archive always has.
  const keys = new Set<string>();
  let total = 0;
  for (const row of daily.rows) {
    const key = dayKey(row.day, row.model);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.day) || typeof row.model !== "string" ||
        !Number.isSafeInteger(row.tokens) || row.tokens < 0 || keys.has(key)) return undefined;
    keys.add(key); total += row.tokens;
  }
  if (total !== report.totalTokens) return undefined;
  // The database stores a lone surrogate as U+FFFD (in SQLite and in PostgreSQL), so names that differ only that way are
  // one row. The old writer wrote them one after another with the ON CONFLICT rule: tokens rose to the largest and the
  // measurement time became this one, in replace and in merge alike. Folding to the largest reproduces that exactly.
  const folded = new Map<string, DayBucket>();
  for (const row of daily.rows) {
    const model = row.model.toWellFormed();
    const key = dayKey(row.day, model);
    folded.set(key, { day: row.day, model, tokens: Math.max(folded.get(key)?.tokens ?? 0, row.tokens) });
  }
  return { timeZone: daily.timeZone, measuredAt: daily.measuredAt, rows: [...folded.values()] };
}

/** `dailyBuckets` for a caller that is about to write the days: an unknown time zone throws here, as it always did. */
export function validDailyBuckets(report: Report): DailyBuckets | undefined {
  const result = dailyBuckets(report);
  if (result !== "zone") return result;
  // Re-running the formatter raises the same RangeError the writer always raised for this report.
  dayFormat(report.tokenDays!.timeZone).format(report.tokenDays!.measuredAt);
  return undefined;
}

/**
 * What archiving `daily` changes in `stored`. `replace` (an accepted read) makes the days of its period exactly its
 * own, so a stored day in the period that the read lacks is removed. `merge` (a partial read) never removes a day and
 * only raises one it measured higher. A row that already holds its final value is not planned at all, so its row
 * version survives and an identical re-import plans nothing.
 */
export function planDayWrites(
  stored: DayStore, daily: DailyBuckets, period: { from: number; to: number } | undefined, mode: "replace" | "merge",
): DayPlan {
  const format = dayFormat(daily.timeZone);
  const day = (ts: number) => format.format(ts);
  const replace = mode === "replace" && period !== undefined;
  const first = replace ? day(period!.from) : "", last = replace ? day(period!.to - 1) : "";
  const inPeriod = (value: string) => replace && value >= first && value <= last;
  const incoming = new Set<string>();
  const remove: StoredDay[] = [], write: StoredDay[] = [];
  for (const row of daily.rows) {
    incoming.add(dayKey(row.day, row.model));
    const held = stored.get(dayKey(row.day, row.model));
    if (inPeriod(row.day)) {
      // Replaced days are written exactly: a held row with the same values stays, any other is removed and inserted.
      if (held?.tokens === row.tokens && held.measuredAt === daily.measuredAt) continue;
      if (held) remove.push(held);
      write.push({ ...row, measuredAt: daily.measuredAt });
    } else if (!held) {
      write.push({ ...row, measuredAt: daily.measuredAt });
    } else {
      // The ON CONFLICT rule of `writeDays`, computed here so a row it would leave unchanged is never sent.
      const measuredAt = row.tokens >= held.tokens ? daily.measuredAt : held.measuredAt;
      const tokens = Math.max(held.tokens, row.tokens);
      if (tokens !== held.tokens || measuredAt !== held.measuredAt) write.push({ ...row, tokens, measuredAt });
    }
  }
  if (replace) {
    for (const held of stored.values()) {
      if (inPeriod(held.day) && !incoming.has(dayKey(held.day, held.model))) remove.push(held);
    }
  }
  return { remove, write };
}

/**
 * Applies a plan to one source and time zone, in batches of at most 200 rows, and keeps `stored` equal to the rows
 * the database now holds. The insert keeps the merge rule: the removals above have already cleared any row a
 * replace rewrites, so only a merge row can meet a conflict, and then the rule keeps the larger value.
 */
export function writeDays(db: Database, source: string, timeZone: string, stored: DayStore, plan: DayPlan): void {
  for (const group of batches(plan.remove)) {
    db.prepare("DELETE FROM spend_token_day WHERE source = ? AND time_zone = ? AND (" +
      group.map(() => "(day = ? AND model = ?)").join(" OR ") + ")")
      .run(source, timeZone, ...group.flatMap((row) => [row.day, row.model]));
  }
  for (const row of plan.remove) stored.delete(dayKey(row.day, row.model));
  for (const group of batches(plan.write)) {
    db.prepare("INSERT INTO spend_token_day VALUES " + group.map(() => "(?,?,?,?,?,?)").join(",") + `
      ON CONFLICT(day,source,time_zone,model) DO UPDATE SET
        measured_at=CASE WHEN excluded.tokens>=spend_token_day.tokens THEN excluded.measured_at ELSE spend_token_day.measured_at END,
        tokens=MAX(spend_token_day.tokens,excluded.tokens)`)
      .run(...group.flatMap((row) => [row.day, source, timeZone, row.model, row.tokens, row.measuredAt]));
  }
  for (const row of plan.write) stored.set(dayKey(row.day, row.model), row);
}
