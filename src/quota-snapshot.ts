// Redacted per-provider quota snapshots written atomically on every live
// `capacity-current` read so downstream routers (such as `routed`) can read
// fresh remaining percentages in <1 ms without spawning Bun or hitting vendor
// APIs under concurrency.
//
// Each provider owns its own file (`<dir>/<provider>.json`) so concurrent
// codex/claude/gemini pollers never race on read-modify-write.
//
// Privacy contract: never persist account emails, account ids, tokens, or
// credit balances — only `profile`, `remainingPercent`, and `updatedAt`.
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type QuotaSnapshotProvider = "codex" | "claude" | "gemini";

export interface QuotaSnapshotRow {
  profile: string;
  remainingPercent: number;
  updatedAt: string;
}

export interface QuotaSnapshotFile {
  version: 1;
  provider: QuotaSnapshotProvider;
  writtenAt: string;
  rows: QuotaSnapshotRow[];
}

const PROFILE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const USAGE_WINDOWS = ["primary", "secondary", "tertiary"] as const;

export function defaultQuotaSnapshotDir(home = homedir()): string {
  const override = process.env.SPENDWATCH_QUOTA_SNAPSHOT_DIR?.trim();
  return override || join(home, ".local/state/spendwatch/quota");
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function remainingPercentOf(usage: Record<string, unknown>): number | undefined {
  const used: number[] = [];
  for (const name of USAGE_WINDOWS) {
    const window = usage[name];
    if (!window || typeof window !== "object") continue;
    const pct = asNumber((window as Record<string, unknown>).usedPercent);
    if (pct !== undefined) used.push(pct);
  }
  if (used.length === 0) return undefined;
  return Math.max(0, Math.min(100, 100 - Math.max(...used)));
}

export function extractQuotaRows(entries: readonly unknown[]): QuotaSnapshotRow[] {
  const byProfile = new Map<string, QuotaSnapshotRow>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const usage = (entry as Record<string, unknown>).usage;
    if (!usage || typeof usage !== "object") continue;
    const record = usage as Record<string, unknown>;
    const rawProfile = typeof record.profile === "string" ? record.profile.trim() : "";
    if (!PROFILE_RE.test(rawProfile)) continue;
    const updatedAt = typeof record.updatedAt === "string" ? record.updatedAt.trim() : "";
    if (!updatedAt) continue;
    const remainingPercent = remainingPercentOf(record);
    if (remainingPercent === undefined) continue;
    byProfile.set(rawProfile, { profile: rawProfile, remainingPercent, updatedAt });
  }
  return Array.from(byProfile.values());
}

/** Atomically writes `<dir>/<provider>.json` when `entries` yields at least one valid row. */
export function writeQuotaSnapshot(
  provider: QuotaSnapshotProvider,
  entries: readonly unknown[],
  options: { dir?: string; now?: number } = {},
): QuotaSnapshotFile | undefined {
  const rows = extractQuotaRows(entries);
  if (rows.length === 0) return undefined;
  const dir = options.dir ?? defaultQuotaSnapshotDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload: QuotaSnapshotFile = {
    version: 1,
    provider,
    writtenAt: new Date(options.now ?? Date.now()).toISOString(),
    rows,
  };
  const target = join(dir, `${provider}.json`);
  const staged = join(dir, `.${provider}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  writeFileSync(staged, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  renameSync(staged, target);
  return payload;
}
