// Reads the `speech-usage-YYYY-MM.jsonl` ledgers the Threadvoice Mac app and the Wieldr server append about
// their speech calls (the shared `speech-usage.v1` format, see docs/app-speech.md). Only the ledger directory
// from a config root is read, in full on every discovery, like AutoReview's job ledger.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { inProject } from "./agent-usage";
import { asSpeechLine, speechEvents, type SpeechLine } from "./speech-usage";
import type { SourceFile } from "./sources";

const LEDGER = /^speech-usage-\d{4}-\d{2}\.jsonl$/;

/**
 * The billable lines of every monthly ledger in `dir`, one SourceFile per line: whole-file re-reads are safe
 * because a line keeps its `id` as its request key, and its version lets an unchanged line fold nothing again.
 * Malformed lines and `ok:false` calls are skipped (a failed call is usually not billed; the apps keep it in the
 * ledger as evidence, Spendwatch counts neither its cost nor it as a request).
 */
export function collectAppSpeech(dir: string, sinceMs: number, account?: string, project?: string, app?: string): SourceFile[] {
  if (!existsSync(dir)) return [];
  // One map for the whole directory, oldest file first: an id seen twice (a re-append after a crash) keeps its
  // last line, whichever monthly file holds it.
  const byId = new Map<string, { raw: string; record: SpeechLine; path: string }>();
  for (const name of readdirSafe(dir).sort()) {
    if (!LEDGER.test(name)) continue;
    const path = join(dir, name);
    let text: string;
    try { text = readFileSync(path, "utf8"); } catch { continue; }
    for (const raw of text.split("\n")) {
      if (!raw.trim()) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { continue; }
      const record = asSpeechLine(parsed);
      if (!record || !record.ok) continue;
      byId.delete(record.id);
      byId.set(record.id, { raw, record, path });
    }
  }
  const files: SourceFile[] = [];
  for (const { raw, record, path } of byId.values()) {
    const ts = Date.parse(record.ts);
    if (ts < sinceMs) continue;
    // One status per app: a directory holding both apps' ledgers must not merge them into one `all` report.
    if (app && record.app !== app) continue;
    if (!inProject(record.app, project)) continue;
    const events = speechEvents(record);
    files.push({
      path,
      key: `speech:${record.app}:${record.id}`,
      project: record.app, source: record.app, account: account ?? "default",
      parse: () => [], ctx: null,
      // The directory is read whole on every discovery and its events replace the last poll's; the version lets an
      // unchanged line fold nothing again.
      events: () => events,
      version: () => `${Bun.hash(raw)}`,
    });
  }
  return files;
}

function readdirSafe(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

const expandHome = (path: string): string => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);

/**
 * Where each app writes its ledger when no config root names it. Wieldr: `MISSION_RUNTIME_SPEECH_USAGE_DIR`, else
 * `speech-usage/` beside `MISSION_RUNTIME_DB_PATH`, else `~/.local/state/mission-runtime/speech-usage`. Threadvoice:
 * `THREADVOICE_SPEECH_USAGE_DIR`, else `~/Library/Application Support/Threadvoice/usage`. Undefined when the app's
 * ledger is switched off.
 */
export function defaultSpeechLedgerDir(app: "threadvoice" | "wieldr"): string | undefined {
  if (app === "wieldr") {
    const configured = process.env.MISSION_RUNTIME_SPEECH_USAGE_DIR?.trim();
    if (configured === "off") return undefined;
    if (configured) return expandHome(configured);
    const db = process.env.MISSION_RUNTIME_DB_PATH?.trim();
    if (db) return join(dirname(expandHome(db)), "speech-usage");
    return join(homedir(), ".local", "state", "mission-runtime", "speech-usage");
  }
  const configured = process.env.THREADVOICE_SPEECH_USAGE_DIR?.trim();
  if (configured) return expandHome(configured);
  return join(homedir(), "Library", "Application Support", "Threadvoice", "usage");
}
