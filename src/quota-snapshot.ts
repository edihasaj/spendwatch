// Redacted per-provider quota snapshots written atomically on every live
// `capacity-current` read so downstream routers (such as `routed`) can read
// fresh remaining percentages in <1 ms without spawning Bun or hitting vendor
// APIs under concurrency.
//
// Each provider owns its own file (`<dir>/<provider>.json`) so concurrent
// codex/claude/gemini pollers never race on read-modify-write. When a partial
// multi-account poll fails for one profile, prior rows for the missing profile
// are preserved with their original `updatedAt` (up to 24h) so downstream
// staleness checks still see the profile instead of silently losing it.
//
// Privacy contract: never persist account emails, account ids, tokens, or
// credit balances — only `profile`, `remainingPercent`, and `updatedAt`.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type QuotaSnapshotProvider = "codex" | "claude" | "gemini";

export interface QuotaPaceWindow {
  usedPercent: number;
  windowMinutes: number;
  resetsAt: string;
}

export interface QuotaSnapshotRow {
  profile: string;
  remainingPercent: number;
  updatedAt: string;
  paceWindow?: QuotaPaceWindow;
}

export interface QuotaSnapshotFile {
  version: 1;
  provider: QuotaSnapshotProvider;
  writtenAt: string;
  rows: QuotaSnapshotRow[];
}

const PROFILE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const USAGE_WINDOWS = ["primary", "secondary", "tertiary"] as const;
const PRIOR_ROW_RETENTION_MS = 24 * 60 * 60 * 1000;

export function defaultQuotaSnapshotDir(home = homedir()): string {
  const override = process.env.SPENDWATCH_QUOTA_SNAPSHOT_DIR?.trim();
  return override || join(home, ".local/state/spendwatch/quota");
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function remainingPercentOfWindows(windows: readonly unknown[]): number | undefined {
  const used: number[] = [];
  for (const window of windows) {
    if (!window || typeof window !== "object") continue;
    const pct = asNumber((window as Record<string, unknown>).usedPercent);
    if (pct !== undefined) used.push(pct);
  }
  if (used.length === 0) return undefined;
  return Math.max(0, Math.min(100, 100 - Math.max(...used)));
}

function remainingPercentOf(usage: Record<string, unknown>): number | undefined {
  return remainingPercentOfWindows(USAGE_WINDOWS.map((name) => usage[name]));
}

function extractPaceWindowFromWindows(windows: readonly unknown[]): QuotaPaceWindow | undefined {
  let best: QuotaPaceWindow | undefined;
  for (const window of windows) {
    if (!window || typeof window !== "object") continue;
    const record = window as Record<string, unknown>;
    const usedPercent = asNumber(record.usedPercent);
    const windowMinutes = asNumber(record.windowMinutes);
    const resetsAt = typeof record.resetsAt === "string" ? record.resetsAt.trim() : "";
    if (usedPercent === undefined || windowMinutes === undefined || windowMinutes <= 0 || !resetsAt) continue;
    const candidate: QuotaPaceWindow = {
      usedPercent: Math.max(0, Math.min(100, usedPercent)),
      windowMinutes,
      resetsAt,
    };
    if (!best || candidate.windowMinutes > best.windowMinutes) best = candidate;
  }
  return best;
}

function extractPaceWindow(usage: Record<string, unknown>): QuotaPaceWindow | undefined {
  return extractPaceWindowFromWindows(USAGE_WINDOWS.map((name) => usage[name]));
}

function bucketsForFamily(usage: Record<string, unknown>, family: string): Record<string, unknown>[] {
  if (!Array.isArray(usage.buckets)) return [];
  return usage.buckets.filter(
    (b): b is Record<string, unknown> =>
      Boolean(b && typeof b === "object" && (b as Record<string, unknown>).family === family),
  );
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

    // Antigravity accounts report two independent quota pools in `usage.buckets`:
    // `antigravity-gemini` (Gemini models) and `antigravity-partner` (Claude & GPT models).
    // Emit each pool as its own row so routers can schedule partner models without
    // mixing their remaining % or pace window with Gemini's.
    const geminiBuckets = bucketsForFamily(record, "antigravity-gemini");
    const partnerBuckets = bucketsForFamily(record, "antigravity-partner");
    if (geminiBuckets.length > 0 || partnerBuckets.length > 0) {
      if (geminiBuckets.length > 0) {
        const remainingPercent = remainingPercentOfWindows(geminiBuckets);
        if (remainingPercent !== undefined) {
          const paceWindow = extractPaceWindowFromWindows(geminiBuckets);
          byProfile.set(rawProfile, {
            profile: rawProfile,
            remainingPercent,
            updatedAt,
            ...(paceWindow ? { paceWindow } : {}),
          });
        }
      }
      if (partnerBuckets.length > 0) {
        const partnerProfile = `${rawProfile}-partner`;
        const remainingPercent = remainingPercentOfWindows(partnerBuckets);
        if (PROFILE_RE.test(partnerProfile) && remainingPercent !== undefined) {
          const paceWindow = extractPaceWindowFromWindows(partnerBuckets);
          byProfile.set(partnerProfile, {
            profile: partnerProfile,
            remainingPercent,
            updatedAt,
            ...(paceWindow ? { paceWindow } : {}),
          });
        }
      }
      continue;
    }

    const remainingPercent = remainingPercentOf(record);
    if (remainingPercent === undefined) continue;
    const paceWindow = extractPaceWindow(record);
    byProfile.set(rawProfile, {
      profile: rawProfile,
      remainingPercent,
      updatedAt,
      ...(paceWindow ? { paceWindow } : {}),
    });
  }
  return Array.from(byProfile.values());
}

function parsePaceWindow(raw: unknown): QuotaPaceWindow | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const usedPercent = asNumber(record.usedPercent);
  const windowMinutes = asNumber(record.windowMinutes);
  const resetsAt = typeof record.resetsAt === "string" ? record.resetsAt.trim() : "";
  if (usedPercent === undefined || windowMinutes === undefined || windowMinutes <= 0 || !resetsAt) return undefined;
  return {
    usedPercent: Math.max(0, Math.min(100, usedPercent)),
    windowMinutes,
    resetsAt,
  };
}

function readExistingRows(path: string, provider: QuotaSnapshotProvider, nowMs: number): QuotaSnapshotRow[] {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1 || parsed.provider !== provider) return [];
    if (!Array.isArray(parsed.rows)) return [];
    const kept: QuotaSnapshotRow[] = [];
    for (const item of parsed.rows) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const profile = typeof row.profile === "string" ? row.profile.trim() : "";
      const updatedAt = typeof row.updatedAt === "string" ? row.updatedAt.trim() : "";
      const remainingPercent = asNumber(row.remainingPercent);
      if (!PROFILE_RE.test(profile) || !updatedAt || remainingPercent === undefined) continue;
      const ts = Date.parse(updatedAt);
      if (!Number.isFinite(ts) || nowMs - ts > PRIOR_ROW_RETENTION_MS) continue;
      const paceWindow = parsePaceWindow(row.paceWindow);
      kept.push({
        profile,
        remainingPercent: Math.max(0, Math.min(100, remainingPercent)),
        updatedAt,
        ...(paceWindow ? { paceWindow } : {}),
      });
    }
    return kept;
  } catch {
    return [];
  }
}

/** Atomically writes `<dir>/<provider>.json` when `entries` yields at least one valid row. */
export function writeQuotaSnapshot(
  provider: QuotaSnapshotProvider,
  entries: readonly unknown[],
  options: { dir?: string; now?: number } = {},
): QuotaSnapshotFile | undefined {
  const freshRows = extractQuotaRows(entries);
  if (freshRows.length === 0) return undefined;
  const nowMs = options.now ?? Date.now();
  const dir = options.dir ?? defaultQuotaSnapshotDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, `${provider}.json`);

  // Merge prior rows for profiles absent from a partial poll, keeping their original updatedAt.
  const merged = new Map<string, QuotaSnapshotRow>();
  for (const prior of readExistingRows(target, provider, nowMs)) merged.set(prior.profile, prior);
  for (const fresh of freshRows) merged.set(fresh.profile, fresh);

  const payload: QuotaSnapshotFile = {
    version: 1,
    provider,
    writtenAt: new Date(nowMs).toISOString(),
    rows: Array.from(merged.values()),
  };
  const staged = join(dir, `.${provider}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    writeFileSync(staged, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
    renameSync(staged, target);
  } catch (err) {
    rmSync(staged, { force: true });
    throw err;
  }
  return payload;
}
