// Reads `agent-usage.v1` ledgers: JSONL files with one record per line about the tokens an agent used, for agents and
// scripts that leave no transcripts. Nothing but the usage figures, the attempt, its times and its project is read.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { asUsageRecord, entryAccount, inProject, projectName, usageEvents, type AgentUsageRecord } from "./agent-usage";
import { autoreviewLedger } from "./autoreview";
import type { SourceFile } from "./sources";

/** The sources read from a ledger alone. Mission Runtime has one too, beside its own store (see mission.ts). */
export const LEDGER_SOURCES = ["autoreview", "probeport", "azure", "oktapod", "openrouter", "products", "scripts"] as const;
export type LedgerSource = (typeof LEDGER_SOURCES)[number] | "mission";

/** `<source>.jsonl` in Spendwatch's own ledger directory, except AutoReview, whose controller keeps its own. */
export function defaultUsageLedger(source: LedgerSource, home = homedir()): string {
  if (source === "autoreview") return autoreviewLedger(home);
  return join(process.env.SPENDWATCH_USAGE_LEDGERS || join(home, ".local", "state", "spendwatch", "usage"), `${source}.jsonl`);
}

const timeOf = (value: unknown): number => typeof value === "string" ? Date.parse(value) : NaN;

/** The ledger's records by attempt: a record repeating an attempt's id replaces the one before it (the totals so far). */
function records(path: string): AgentUsageRecord[] {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return []; }
  const byAttempt = new Map<string, AgentUsageRecord>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let record: AgentUsageRecord | undefined;
    try { record = asUsageRecord(JSON.parse(line)); } catch {}
    if (!record || !Number.isFinite(timeOf(record.updated_at))) continue;
    // Deleted first so a replaced attempt keeps the position of its latest line.
    byAttempt.delete(record.attempt_id);
    byAttempt.set(record.attempt_id, record);
  }
  return [...byAttempt.values()];
}

export function collectUsageLedger(path: string, source: LedgerSource, sinceMs: number, account?: string, filter?: string): SourceFile[] {
  if (!existsSync(path)) return [];
  try {
    const files: SourceFile[] = [];
    for (const record of records(path)) {
      const updated = timeOf(record.updated_at), started = timeOf(record.started_at);
      if (updated < sinceMs) continue;
      const ts = Number.isFinite(started) ? started : updated;
      const project = projectName(record.project);
      if (!inProject(project, filter)) continue;
      for (const found of usageEvents(record, { ts, project })) {
        files.push({
          path, key: `${source}:${record.attempt_id}:${found.id}`, project, source,
          account: entryAccount(found.entry, account), parse: () => [], ctx: null,
          // The file is read whole on every discovery and its events replace the last poll's; the version lets an
          // unchanged record fold nothing again.
          events: () => found.events,
          version: () => `${Bun.hash(JSON.stringify(record.entries[found.index]) + String(record.updated_at))}`,
        });
      }
    }
    return files;
  } catch { return []; }
}
