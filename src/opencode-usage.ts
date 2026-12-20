// Local-model usage from opencode's own SQLite store, in read-only mode. T3 Code and routed run the self-hosted model
// through opencode, so this is where that work is recorded. Only token counts, times, the model id and the session's
// folder are read: no prompt, answer or tool output enters this process.
import { join } from "node:path";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { inProject } from "./agent-usage";
import { LOCAL_QWEN_ACCOUNT } from "./local-qwen-model";
import { columnsOf, openStore } from "./mission";
import type { Event } from "./parse";
import { projectFromCwd } from "./projects";
import type { SourceFile } from "./sources";

/** The self-hosted provider in `manager/configs/t3code/opencode-providers.json`. Paid providers are not counted here. */
const LOCAL_PROVIDER = "qwen-local";
/**
 * Earlier work is left out on purpose: reports for past days were published without it, and adding it now would
 * change them. The owner asked for history to stay as it was (20 December 2026).
 */
export const OPENCODE_COUNT_FROM_MS = Date.parse("2026-12-20T10:00:00Z");

interface CallRow { id: string; model: string | null; ts: number; updated: number; input: number | null; output: number | null; reasoning: number | null; read: number | null; write: number | null }
interface SessionRow { id: string; directory: string | null }

export function defaultOpencodeRoots(): string[] {
  return [join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "opencode.db")];
}

// A fork copies its parent's messages with their original times, so a session owns only what it created itself.
const OWNED = `m.type = 'assistant' AND m.time_created >= ? AND m.time_created >= s.time_created
  AND json_extract(m.data, '$.model.providerID') = '${LOCAL_PROVIDER}' AND json_extract(m.data, '$.tokens.output') IS NOT NULL`;

const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

function sessionEvents(path: string, session: string, project: string, fromMs: number): { version: string; events: Event[] } | undefined {
  let db: ReturnType<typeof openStore> | undefined;
  try {
    db = openStore(path);
    const rows = db.query<CallRow, [number, string]>(`
      SELECT m.id AS id, json_extract(m.data, '$.model.id') AS model, m.time_created AS ts, m.time_updated AS updated,
        json_extract(m.data, '$.tokens.input') AS input, json_extract(m.data, '$.tokens.output') AS output,
        json_extract(m.data, '$.tokens.reasoning') AS reasoning, json_extract(m.data, '$.tokens.cache.read') AS read,
        json_extract(m.data, '$.tokens.cache.write') AS write
      FROM session_message m JOIN session_v2 s ON s.id = m.session_id
      WHERE ${OWNED} AND m.session_id = ? ORDER BY m.time_created, m.id
    `).all(fromMs, session);
    const events: Event[] = [{ t: "meta", sessionId: session, project, ts: 0 }];
    for (const row of rows) {
      events.push({
        t: "api", sessionId: session, requestId: row.id, model: row.model ?? undefined,
        // opencode stores the uncached input, and the reasoning tokens beside the rest of the output.
        usage: { input: count(row.input), output: count(row.output) + count(row.reasoning), cacheRead: count(row.read), cache5m: count(row.write), cache1h: 0 },
        sidechain: false, ts: row.ts,
      });
    }
    return { version: `${rows.length}:${rows.reduce((last, row) => Math.max(last, row.updated), 0)}`, events };
  } catch { return undefined; } finally { db?.close(); }
}

export interface OpencodeRead { files: SourceFile[]; unreadable: boolean }

/** One entry per session with local-model calls in the window. A missing or differently shaped store reports nothing. */
export function readOpencode(path: string, sinceMs: number, account?: string, project?: string, countFromMs = OPENCODE_COUNT_FROM_MS): OpencodeRead {
  if (!existsSync(path)) return { files: [], unreadable: false };
  const fromMs = Math.max(sinceMs, countFromMs);
  let db: ReturnType<typeof openStore> | undefined;
  try {
    db = openStore(path);
    const message = columnsOf(db, "session_message"), session = columnsOf(db, "session_v2");
    if (!["id", "session_id", "type", "time_created", "time_updated", "data"].every((column) => message.has(column))
      || !["id", "directory", "time_created"].every((column) => session.has(column))) return { files: [], unreadable: false };
    const sessions = db.query<SessionRow, [number]>(`
      SELECT s.id AS id, s.directory AS directory FROM session_v2 s
      WHERE EXISTS (SELECT 1 FROM session_message m WHERE m.session_id = s.id AND ${OWNED}) ORDER BY s.id
    `).all(fromMs);
    const files = sessions.flatMap((row): SourceFile[] => {
      const name = row.directory ? projectFromCwd(row.directory) : "?";
      if (!inProject(name, project)) return [];
      return [{
        path, key: `opencode:${row.id}`, project: name, source: "opencode", account: account ?? LOCAL_QWEN_ACCOUNT,
        parse: () => [], ctx: null,
        // A running session grows, so each read gives all its calls again and replaces the last read.
        snapshot: () => sessionEvents(path, row.id, name, fromMs),
      }];
    });
    return { files, unreadable: false };
  } catch { return { files: [], unreadable: true }; } finally { db?.close(); }
}
