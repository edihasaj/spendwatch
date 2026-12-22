import { Database } from "./database";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { createGunzip } from "node:zlib";
import type { CapacityProvider, CodexLimitAccount, LimitWindow } from "./limits";
import { capacityHistoryQueries } from "./capacity-history-query";

const CAPACITY_SCHEMA = `
CREATE TABLE IF NOT EXISTS capacity_history (
  sample_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  account TEXT NOT NULL,
  window_kind TEXT NOT NULL,
  sampled_at_ms INTEGER NOT NULL,
  observed_at TEXT NOT NULL,
  used_percent REAL NOT NULL,
  resets_at_ms INTEGER,
  window_minutes INTEGER NOT NULL,
  source TEXT NOT NULL,
  devices TEXT NOT NULL,
  prediction_delta REAL,
  prediction_expected REAL,
  prediction_will_last INTEGER,
  prediction_runs_out_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_capacity_history_time
  ON capacity_history(sampled_at_ms);
CREATE INDEX IF NOT EXISTS idx_capacity_history_account
  ON capacity_history(provider, account, window_kind, sampled_at_ms);
CREATE INDEX IF NOT EXISTS idx_capacity_history_account_nocase
  ON capacity_history(provider, account COLLATE NOCASE, window_kind, sampled_at_ms);
CREATE INDEX IF NOT EXISTS idx_capacity_history_source_devices
  ON capacity_history(source, devices, sampled_at_ms);

CREATE TABLE IF NOT EXISTS capacity_account_history (
  sample_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  account TEXT NOT NULL,
  sampled_at_ms INTEGER NOT NULL,
  observed_at TEXT NOT NULL,
  plan TEXT NOT NULL,
  organization TEXT,
  devices TEXT NOT NULL,
  copilot_chat_unlimited INTEGER,
  copilot_completions_unlimited INTEGER,
  copilot_premium_unlimited INTEGER,
  copilot_premium_credits_used REAL,
  copilot_overage_permitted INTEGER,
  copilot_token_based_billing INTEGER,
  copilot_resets_at_ms INTEGER,
  copilot_seat_assigned_at_ms INTEGER,
  api_balance_available INTEGER,
  api_balances_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_capacity_account_history_time
  ON capacity_account_history(sampled_at_ms);
CREATE INDEX IF NOT EXISTS idx_capacity_account_history_account
  ON capacity_account_history(provider, account, sampled_at_ms);

CREATE TABLE IF NOT EXISTS capacity_retention (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  history_floor_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
`;

/**
 * The newest session-log sample of one device, asked by `/api/managed-watermark` before an upload.
 * It relies on idx_capacity_history_source_devices: with only the time index, a device whose last
 * sample is old or missing walks the whole table backwards (3.7 million rows, 35 seconds).
 */
export const CAPACITY_WATERMARK_QUERY =
  "SELECT sampled_at_ms FROM capacity_history WHERE source='codex-session-log' AND devices=? ORDER BY sampled_at_ms DESC LIMIT 1";

interface HistoricalWindowInput {
  kind?: unknown;
  usedPercent?: unknown;
  resetsAt?: unknown;
  windowMinutes?: unknown;
}

interface HistoricalRecordInput {
  provider?: unknown;
  account?: unknown;
  device?: unknown;
  source?: unknown;
  sampledAt?: unknown;
  plan?: unknown;
  windows?: unknown;
}

type CapacityWindowValues = [
  string, string, string, string, number, string, number, number | null,
  number, string, string, number | null, number | null, number | null, number | null,
];

const CAPACITY_HISTORY_INSERT = `
  INSERT OR IGNORE INTO capacity_history(
    sample_key, provider, account, window_kind, sampled_at_ms, observed_at,
    used_percent, resets_at_ms, window_minutes, source, devices,
    prediction_delta, prediction_expected, prediction_will_last,
    prediction_runs_out_at_ms
  )
`;
const CAPACITY_HISTORY_VALUES = "(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
const CAPACITY_HISTORY_IMPORT_BATCH_SIZE = 250;
// Eight 250-row statements per commit. The writer lock is held for a few dozen
// round trips at most, so another archive writer never waits long for it.
const CAPACITY_HISTORY_COMMIT_ROWS = 2_000;

export interface CapacityHistoryPoint {
  at: number;
  value: number;
  resetsAt?: number;
}

export interface CapacityHistorySeries {
  provider: CapacityProvider;
  account: string;
  kind: "session" | "weekly" | "credits";
  points: CapacityHistoryPoint[];
  sampleCount: number;
}

export interface CapacityHistoryDataset {
  generatedAt: number;
  firstSampleAt?: number;
  lastSampleAt?: number;
  sampleCount: number;
  series: CapacityHistorySeries[];
}

function parsedTime(value: unknown): number | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function cleanPart(value: string): string {
  return value.replace(/[|\n\r]/g, "-").trim();
}

function windowSampleKey(
  provider: string,
  account: string,
  kind: string,
  sampledAt: number,
  usedPercent: number,
  resetsAt?: number,
): string {
  return [provider, cleanPart(account.toLowerCase()), kind, Math.round(sampledAt), usedPercent, resetsAt ?? ""].join("|");
}

function capacityWindowValues(
  account: { provider: string; account: string; devices: string[] },
  kind: "session" | "weekly",
  window: LimitWindow,
  sampledAt: number,
  observedAt: string,
  source: string,
): CapacityWindowValues {
  const resetsAt = parsedTime(window.resetsAt);
  const prediction = window.prediction;
  return [
    windowSampleKey(account.provider, account.account, kind, sampledAt, window.usedPercent, resetsAt),
    account.provider,
    account.account,
    kind,
    sampledAt,
    observedAt,
    window.usedPercent,
    resetsAt ?? null,
    window.windowMinutes,
    source,
    JSON.stringify(account.devices),
    prediction?.deltaPercent ?? null,
    prediction?.expectedUsedPercent ?? null,
    prediction ? Number(prediction.willLastToReset) : null,
    prediction?.runsOutAt ? parsedTime(prediction.runsOutAt) ?? null : null,
  ];
}

export function openCapacityDatabase(path: string): Database {
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 10000;");
  ensureCapacitySchema(db);
  return db;
}

/** Creates the capacity history tables and adds columns that older databases lack. */
export function ensureCapacitySchema(db: Database): void {
  db.exec(CAPACITY_SCHEMA);
  const accountColumns = new Set(db.query<{ name: string }, []>(
    "PRAGMA table_info(capacity_account_history)",
  ).all().map((column) => column.name));
  if (!accountColumns.has("api_balance_available")) {
    db.exec("ALTER TABLE capacity_account_history ADD COLUMN api_balance_available INTEGER");
  }
  if (!accountColumns.has("api_balances_json")) {
    db.exec("ALTER TABLE capacity_account_history ADD COLUMN api_balances_json TEXT");
  }
  if (!accountColumns.has("copilot_overage_permitted")) {
    db.exec("ALTER TABLE capacity_account_history ADD COLUMN copilot_overage_permitted INTEGER");
  }
  if (!accountColumns.has("copilot_token_based_billing")) {
    db.exec("ALTER TABLE capacity_account_history ADD COLUMN copilot_token_based_billing INTEGER");
  }
  if (!accountColumns.has("copilot_resets_at_ms")) {
    db.exec("ALTER TABLE capacity_account_history ADD COLUMN copilot_resets_at_ms INTEGER");
  }
  if (!accountColumns.has("copilot_seat_assigned_at_ms")) {
    db.exec("ALTER TABLE capacity_account_history ADD COLUMN copilot_seat_assigned_at_ms INTEGER");
  }
}

function insertWindow(
  statement: ReturnType<Database["prepare"]>,
  account: { provider: string; account: string; devices: string[] },
  kind: "session" | "weekly",
  window: LimitWindow,
  sampledAt: number,
  observedAt: string,
  source: string,
): boolean {
  const result = statement.run(...capacityWindowValues(account, kind, window, sampledAt, observedAt, source));
  return result.changes > 0;
}

export function writeCapacitySnapshot(
  path: string,
  accounts: CodexLimitAccount[],
  opts: { collectedAt: number },
): { rows: number } {
  const db = openCapacityDatabase(path);
  try {
    return recordCapacitySnapshot(db, accounts, opts);
  } finally {
    db.close();
  }
}

/** Appends account and window samples to an open capacity database; a repeated sample is ignored. */
export function recordCapacitySnapshot(
  db: Database,
  accounts: CodexLimitAccount[],
  opts: { collectedAt: number },
): { rows: number } {
  const insertAccount = db.prepare(`
    INSERT OR IGNORE INTO capacity_account_history(
      sample_key, provider, account, sampled_at_ms, observed_at, plan,
      organization, devices, copilot_chat_unlimited,
      copilot_completions_unlimited, copilot_premium_unlimited,
      copilot_premium_credits_used, copilot_overage_permitted,
      copilot_token_based_billing, copilot_resets_at_ms,
      copilot_seat_assigned_at_ms, api_balance_available, api_balances_json
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  const insertHistory = db.prepare(`${CAPACITY_HISTORY_INSERT} VALUES ${CAPACITY_HISTORY_VALUES}`);
  let rows = 0;
  const tx = db.transaction(() => {
    for (const account of accounts) {
      // Local Qwen has no quota cycle. Its client token metrics remain in the
      // spend report; putting it in this quota/history store would create an
      // empty or misleading capacity series.
      if (account.provider === "qwen") continue;
      const sampledAt = parsedTime(account.updatedAt) ?? opts.collectedAt;
      const observedAt = account.updatedAt ?? new Date(sampledAt).toISOString();
      const accountKey = [account.provider, cleanPart(account.email.toLowerCase()), sampledAt].join("|");
      const result = insertAccount.run(
        accountKey,
        account.provider,
        account.email,
        sampledAt,
        observedAt,
        account.plan,
        account.organization ?? null,
        JSON.stringify(account.devices),
        // Copilot capacity is no longer collected; these columns keep only samples recorded before its removal.
        null, null, null, null, null, null, null, null,
        account.route?.available === undefined ? null : Number(account.route.available),
        account.route ? JSON.stringify(account.route.balances) : null,
      );
      rows += result.changes;
      if (account.session) rows += Number(insertWindow(insertHistory, { provider: account.provider, account: account.email, devices: account.devices }, "session", account.session, sampledAt, observedAt, "live"));
      if (account.weekly) rows += Number(insertWindow(insertHistory, { provider: account.provider, account: account.email, devices: account.devices }, "weekly", account.weekly, sampledAt, observedAt, "live"));
    }
  });
  tx();
  return { rows };
}

/** Copilot and Grok are no longer collected, but their recorded capacity history stays. */
type HistoricalProvider = CapacityProvider | "copilot" | "grok";

function normalizeHistoricalRecord(value: unknown): {
  provider: HistoricalProvider;
  account: string;
  device: string;
  source: string;
  sampledAt: number;
  plan: string;
  windows: Array<{ kind: "session" | "weekly"; window: LimitWindow }>;
} | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as HistoricalRecordInput;
  // Qwen is self-hosted unlimited capacity, not a quota-history provider.
  if (record.provider === "qwen") return undefined;
  if (record.provider !== "codex" && record.provider !== "claude" && record.provider !== "gemini"
    && record.provider !== "copilot"
    && record.provider !== "openrouter" && record.provider !== "lokai" && record.provider !== "grok") return undefined;
  if (typeof record.account !== "string" || !record.account.trim()) return undefined;
  const sampledAt = parsedTime(record.sampledAt);
  if (sampledAt === undefined || !Array.isArray(record.windows)) return undefined;
  const windows = record.windows.flatMap((raw): Array<{ kind: "session" | "weekly"; window: LimitWindow }> => {
    if (!raw || typeof raw !== "object") return [];
    const input = raw as HistoricalWindowInput;
    const usedPercent = finiteNumber(input.usedPercent);
    const windowMinutes = finiteNumber(input.windowMinutes);
    if ((input.kind !== "session" && input.kind !== "weekly") || usedPercent === undefined || windowMinutes === undefined || windowMinutes <= 0) return [];
    return [{
      kind: input.kind,
      window: {
        usedPercent: Math.min(100, Math.max(0, usedPercent)),
        windowMinutes,
        resetsAt: typeof input.resetsAt === "string" ? input.resetsAt : undefined,
      },
    }];
  });
  if (!windows.length) return undefined;
  return {
    provider: record.provider,
    account: record.account.trim(),
    device: typeof record.device === "string" ? record.device.trim().toLowerCase() : "historical",
    source: typeof record.source === "string" ? record.source.trim() : "historical",
    sampledAt,
    plan: typeof record.plan === "string" ? record.plan : "unknown",
    windows,
  };
}

/**
 * Yields the lines of a JSONL file (plain or `.gz`), reading 64 KiB at a time so the whole file
 * is never held in memory. Lines and their order match `text.split("\n").filter(Boolean)`: a
 * multi-byte character split across two reads is decoded whole by a StringDecoder.
 */
export async function* historyLines(input: string): AsyncGenerator<string> {
  const source = createReadStream(input, { highWaterMark: 64 * 1024 });
  // pipeline, not .pipe: an error on the file must reach the reader instead of leaving it waiting.
  const stream: AsyncIterable<Buffer> = input.endsWith(".gz")
    ? pipeline(source, createGunzip(), () => {})
    : source;
  const decoder = new StringDecoder("utf8");
  let carry = "";
  for await (const chunk of stream) {
    const text = carry + decoder.write(chunk);
    let start = 0;
    let index: number;
    while ((index = text.indexOf("\n", start)) >= 0) {
      const line = text.slice(start, index);
      start = index + 1;
      if (line) yield line;
    }
    carry = text.slice(start);
  }
  const rest = carry + decoder.end();
  if (rest) yield rest;
}

/**
 * Imports recorded capacity history. A file is committed in chunks of about
 * CAPACITY_HISTORY_COMMIT_ROWS windows, not as one transaction. A managed writer
 * holds the shared writer lock for its whole transaction, and any other archive
 * writer that arrives meanwhile waits for it, so a file-long transaction made
 * them fail with 55P03. Each chunk releases the lock when it commits. Source order is
 * kept across chunks, so first-sample-wins still decides conflicts, and a retry of
 * an interrupted file converges because repeated samples are ignored.
 */
export async function importCapacityHistory(path: string, inputs: string[]): Promise<{ inserted: number; accepted: number }> {
  const db = openCapacityDatabase(path);
  try {
    const retention = db.query("SELECT history_floor_ms FROM capacity_retention WHERE id = 1").get() as { history_floor_ms: number } | null;
    const historyFloor = retention?.history_floor_ms ?? Number.NEGATIVE_INFINITY;
    let inserted = 0;
    let accepted = 0;
    const commitChunk = db.transaction((rows: CapacityWindowValues[]) => {
      for (let start = 0; start < rows.length; start += CAPACITY_HISTORY_IMPORT_BATCH_SIZE) {
        const batch = rows.slice(start, start + CAPACITY_HISTORY_IMPORT_BATCH_SIZE);
        const insert = db.prepare(
          `${CAPACITY_HISTORY_INSERT} VALUES ${batch.map(() => CAPACITY_HISTORY_VALUES).join(",")}`,
        );
        inserted += insert.run(...batch.flat()).changes;
      }
    });
    for (const input of inputs) {
      let pending: CapacityWindowValues[] = [];
      for await (const line of historyLines(input)) {
        let record: ReturnType<typeof normalizeHistoricalRecord>;
        try {
          record = normalizeHistoricalRecord(JSON.parse(line));
        } catch {
          continue;
        }
        if (!record || record.sampledAt < historyFloor) continue;
        accepted++;
        const observedAt = new Date(record.sampledAt).toISOString();
        for (const item of record.windows) {
          pending.push(capacityWindowValues(
            { provider: record.provider, account: record.account, devices: [record.device] },
            item.kind,
            item.window,
            record.sampledAt,
            observedAt,
            record.source,
          ));
        }
        if (pending.length >= CAPACITY_HISTORY_COMMIT_ROWS) {
          commitChunk(pending);
          pending = [];
        }
      }
      if (pending.length) commitChunk(pending);
    }
    return { inserted, accepted };
  } finally {
    db.close();
  }
}

interface HistoryRow {
  provider: CapacityProvider;
  account: string;
  kind: "session" | "weekly";
  sampledAt: number;
  value: number;
  resetsAt: number | null;
  sampleCount: number;
}

interface CreditRow {
  provider: CapacityProvider;
  account: string;
  sampledAt: number;
  value: number;
  sampleCount: number;
}

export function loadCapacityHistory(path: string, nowMs = Date.now()): CapacityHistoryDataset {
  const db = openCapacityDatabase(path);
  const historyMeta = db.query<{ count: number; firstAt: number | null; lastAt: number | null }, []>(`
    SELECT COUNT(*) AS count, MIN(sampled_at_ms) AS firstAt, MAX(sampled_at_ms) AS lastAt
    FROM capacity_history
  `).get();
  const accountMeta = db.query<{ count: number; firstAt: number | null; lastAt: number | null }, []>(`
    SELECT COUNT(*) AS count, MIN(sampled_at_ms) AS firstAt, MAX(sampled_at_ms) AS lastAt
    FROM capacity_account_history
  `).get();
  const queries = capacityHistoryQueries(nowMs);
  const rows = db.query<HistoryRow, []>(queries.history).all();
  const creditRows = db.query<CreditRow, []>(queries.credits).all();
  const series = new Map<string, CapacityHistorySeries>();
  for (const row of rows) {
    const key = `${row.provider}:${row.account}:${row.kind}`;
    const item = series.get(key) ?? {
      provider: row.provider,
      account: row.account,
      kind: row.kind,
      points: [],
      sampleCount: row.sampleCount,
    };
    item.points.push({ at: row.sampledAt, value: row.value, resetsAt: row.resetsAt ?? undefined });
    series.set(key, item);
  }
  for (const row of creditRows) {
    const key = `${row.provider}:${row.account}:credits`;
    const item = series.get(key) ?? {
      provider: row.provider,
      account: row.account,
      kind: "credits" as const,
      points: [],
      sampleCount: row.sampleCount,
    };
    item.points.push({ at: row.sampledAt, value: row.value });
    series.set(key, item);
  }
  db.close();
  const firstValues = [historyMeta?.firstAt, accountMeta?.firstAt].filter((value): value is number => typeof value === "number");
  const lastValues = [historyMeta?.lastAt, accountMeta?.lastAt].filter((value): value is number => typeof value === "number");
  return {
    generatedAt: nowMs,
    firstSampleAt: firstValues.length ? Math.min(...firstValues) : undefined,
    lastSampleAt: lastValues.length ? Math.max(...lastValues) : undefined,
    sampleCount: (historyMeta?.count ?? 0) + (accountMeta?.count ?? 0),
    series: [...series.values()],
  };
}
