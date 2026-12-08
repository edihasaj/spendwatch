// Read the Antigravity CLI's (`agy`) own session stores: one SQLite file per conversation.
//
// Google moved Gemini-subscription usage to `agy`, and T3's Antigravity providers run it under their
// own app-data homes, so these turns appear nowhere the Gemini CLI collector looks. Each store holds
// protobuf blobs with no published schema; `docs/gemini.md` records the field mapping verified
// against real files. This module reads only the numbered fields it bills — blobs also hold prompts,
// tool arguments and MCP auth headers, which are never decoded to strings or logged.
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { UNKNOWN_GEMINI_ACCOUNT } from "./gemini";
import { accountAt, readAccountTimeline, type AccountTimeline } from "./antigravity-account-timeline";
import type { AccountAttribution } from "./codex-account-attribution";
import { antigravityAccountEmail, antigravityStoresDirectory } from "./gemini-credential";
import { projectFromCwd } from "./projects";
import type { Event } from "./parse";
import type { SourceFile } from "./sources";

/** The model a generation names nowhere in its blob. It is still a Gemini turn; the generic rate bills it. */
export const ANTIGRAVITY_DEFAULT_MODEL = "gemini-antigravity";

// ---- minimal protobuf walker ---------------------------------------------------
// Enough of the wire format to reach the numbered fields below: varints and
// length-delimited nests. A truncated or unknown-wire blob stops where it can no
// longer trust the bytes rather than throwing out of the collector.

interface ProtoField {
  field: number;
  wire: number;
  /** varint value for wire 0, the raw payload bytes for wire 2 */
  value: bigint | Uint8Array;
}

function readVarint(buf: Uint8Array, at: { i: number }): bigint {
  let value = 0n;
  let shift = 0n;
  for (;;) {
    const byte = buf[at.i++];
    if (byte === undefined) throw new RangeError("varint truncated");
    value |= BigInt(byte & 0x7f) << shift;
    if (!(byte & 0x80)) return value;
    shift += 7n;
    if (shift > 63n) throw new RangeError("varint too long");
  }
}

function protoFields(buf: Uint8Array): ProtoField[] {
  const out: ProtoField[] = [];
  const at = { i: 0 };
  try {
    while (at.i < buf.length) {
      const tag = readVarint(buf, at);
      const field = Number(tag >> 3n);
      const wire = Number(tag & 7n);
      if (!field) return out;
      if (wire === 0) out.push({ field, wire, value: readVarint(buf, at) });
      else if (wire === 2) {
        const len = Number(readVarint(buf, at));
        if (!Number.isSafeInteger(len) || at.i + len > buf.length) return out;
        out.push({ field, wire, value: buf.subarray(at.i, at.i + len) });
        at.i += len;
      } else if (wire === 5) at.i += 4;
      else if (wire === 1) at.i += 8;
      else return out; // fixed-32/fixed-64 payloads are read past; anything else is untrustworthy
    }
  } catch {
    return out; // keep the prefix that did parse
  }
  return out;
}

const bytesAt = (buf: Uint8Array | undefined, field: number): Uint8Array | undefined =>
  buf && (protoFields(buf).find((f) => f.field === field && f.wire === 2)?.value as Uint8Array | undefined);

const intAt = (buf: Uint8Array | undefined, field: number): number | undefined => {
  const found = buf && protoFields(buf).find((f) => f.field === field && f.wire === 0)?.value;
  if (typeof found !== "bigint" || found < 0n || found > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return Number(found);
};

/** Decode a string only for the fields this format documents as strings; never for whole blobs. */
function decodeText(bytes: Uint8Array | undefined): string | undefined {
  if (!bytes || !bytes.length || bytes.length > 4096) return undefined;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.trim() ? text : undefined;
  } catch {
    return undefined; // bytes that are not text are not the field we wanted
  }
}

const textAt = (buf: Uint8Array | undefined, field: number): string | undefined =>
  decodeText(bytesAt(buf, field));

/** A protobuf Timestamp: {1: seconds, 2: nanos}, as the steps and trajectory blobs carry it. */
function timestampMs(ts: Uint8Array | undefined): number | undefined {
  if (!ts) return undefined;
  const seconds = intAt(ts, 1);
  if (seconds === undefined || seconds <= 0) return undefined;
  const nanos = intAt(ts, 2) ?? 0;
  return seconds * 1000 + Math.round(nanos / 1_000_000);
}

// ---- one conversation store ------------------------------------------------------

interface Generation {
  /** The call's own id: the response id, else the turn id and row index. Unique per API call. */
  id: string;
  /** The user turn the call belongs to (`.4`); several calls share it, so it is never a dedupe key. */
  turnId: string;
  /** The step this call ended on (`last_step_index` in `.1.20`), which times the call. */
  lastStep?: number;
  model: string;
  input: number;
  cacheRead: number;
  output: number;
}

/** `.1.20` is a repeated `{1: key, 2: value}` map; only `last_step_index` is read from it. */
function lastStepIndex(inner: Uint8Array | undefined): number | undefined {
  if (!inner) return undefined;
  for (const f of protoFields(inner)) {
    if (f.field !== 20 || f.wire !== 2) continue;
    if (textAt(f.value as Uint8Array, 1) !== "last_step_index") continue;
    const value = Number(textAt(f.value as Uint8Array, 2));
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }
  return undefined;
}

/**
 * One `gen_metadata` row's blob: `{4: turn id, 1: {4: usage, 19: model, 20: labels}, 3: {28: model}}`.
 * Usage is `{2: fresh input, 5: cached input, 3: total output, 9/10: response/thinking split, 7: response id}`;
 * the split is never added again because `.3` already equals its parts. `.4` names the user turn, and one
 * turn makes many calls (47 rows shared 5 turn ids in a real store), so a call is keyed by its response id.
 * Undefined on anything this reader cannot trust — a row with no turn id is not a call, and neither is one
 * that names no tokens.
 */
function readGeneration(data: Uint8Array, row: number): Generation | undefined {
  const turnId = textAt(data, 4);
  if (!turnId) return undefined;
  const inner = bytesAt(data, 1);
  const usage = bytesAt(inner, 4);
  const id = textAt(usage, 7) ?? `${turnId}:${row}`;
  const input = intAt(usage, 2) ?? 0;
  const cacheRead = intAt(usage, 5) ?? 0;
  const response = intAt(usage, 9) ?? 0;
  const thinking = intAt(usage, 10) ?? 0;
  const output = intAt(usage, 3) ?? (response + thinking);
  if (input < 0 || cacheRead < 0 || output < 0 || (!input && !cacheRead && !output)) return undefined;
  const model =
    textAt(inner, 19) ?? textAt(bytesAt(data, 3), 28) ?? ANTIGRAVITY_DEFAULT_MODEL;
  return { id, turnId, lastStep: lastStepIndex(inner), model, input, cacheRead, output };
}

interface StepTimes {
  /** `steps.idx` → that step's `{1: {1: seconds, 2: nanos}}` time. */
  byStep: Map<number, number>;
  /** `steps.metadata.12` (the turn id) → the earliest time among the turn's steps. */
  byTurn: Map<string, number>;
}

/** Every step's time, by its index and by the turn it belongs to. */
function stepTimes(db: Database): StepTimes {
  const byStep = new Map<number, number>();
  const times = new Map<string, number>();
  let rows: Array<{ idx: number; metadata: Uint8Array | null }>;
  try {
    rows = db.query<{ idx: number; metadata: Uint8Array | null }, []>("SELECT idx, metadata FROM steps").all();
  } catch {
    return { byStep, byTurn: times }; // a store without the table still bills from the trajectory's own time
  }
  for (const { idx, metadata } of rows) {
    if (!metadata) continue;
    try {
      const fields = protoFields(metadata instanceof Uint8Array ? metadata : new Uint8Array(metadata));
      const id = fields.find((f) => f.field === 12 && f.wire === 2);
      const ts = fields.find((f) => f.field === 1 && f.wire === 2);
      if (!ts) continue;
      const at = timestampMs(ts.value as Uint8Array);
      if (at === undefined) continue;
      if (Number.isSafeInteger(idx)) byStep.set(idx, at);
      const key = id && decodeText(id.value as Uint8Array); // the payload *is* the id, not a message holding it
      if (!key) continue;
      const held = times.get(key);
      if (held === undefined || at < held) times.set(key, at);
    } catch {
      continue; // a step this reader cannot parse is not a step
    }
  }
  return { byStep, byTurn: times };
}

/** `trajectory_metadata_blob`: the workspace the conversation ran in, and when it was created. */
function readTrajectory(db: Database): { project: string; createdMs?: number } {
  let project = "?";
  let createdMs: number | undefined;
  try {
    const row = db.query<{ data: Uint8Array | null }, []>(
      "SELECT data FROM trajectory_metadata_blob WHERE id = 'main'",
    ).get();
    if (row?.data) {
      const fields = protoFields(row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data));
      createdMs = timestampMs(fields.find((f) => f.field === 2 && f.wire === 2)?.value as Uint8Array | undefined);
      const uris: string[] = [];
      for (const f of fields) if (f.field === 7 && f.wire === 2) {
        const uri = decodeText(f.value as Uint8Array);
        if (uri?.startsWith("file://")) uris.push(uri);
      }
      if (!uris.length) for (const f of fields) if (f.field === 1 && f.wire === 2) {
        const uri = decodeText(bytesAt(f.value as Uint8Array, 1));
        if (uri?.startsWith("file://")) uris.push(uri);
      }
      const path = uris.length ? decodeURIComponent(uris[0]!.slice("file://".length)) : undefined;
      if (path) project = projectFromCwd(path);
    }
  } catch {
    // a trajectory this reader cannot parse names neither project nor time; the events still bill
  }
  return { project, createdMs };
}

/**
 * Every generation of one store as events. A generation without a matching step falls back to the
 * conversation's creation time; a row whose blob does not parse is skipped, never fatal. `timeline` is read only
 * when a generation needs it, and names the account each call ran as (see `accountAt`).
 */
function conversationEvents(db: Database, sessionId: string, timeline: () => AccountTimeline): { project: string; events: Event[] } {
  const { project, createdMs } = readTrajectory(db);
  const times = stepTimes(db);
  const events: Event[] = [{ t: "meta", sessionId, project, ts: 0 }];
  const seen = new Set<string>();
  let rows: Array<{ idx: number; data: Uint8Array | null }>;
  try {
    rows = db.query<{ idx: number; data: Uint8Array | null }, []>(
      "SELECT idx, data FROM gen_metadata ORDER BY idx",
    ).all();
  } catch {
    return { project, events }; // no generations table: nothing to bill
  }
  for (const { idx, data } of rows) {
    if (!data) continue;
    try {
      const gen = readGeneration(data instanceof Uint8Array ? data : new Uint8Array(data), idx);
      // The response id is unique per call; one that arrived twice is the same call, not a second one.
      if (!gen || seen.has(gen.id)) continue;
      seen.add(gen.id);
      // The call's own last step times it; a call naming none takes its turn's first step, then the conversation's start.
      const ts = (gen.lastStep !== undefined ? times.byStep.get(gen.lastStep) : undefined)
        ?? times.byTurn.get(gen.turnId) ?? createdMs ?? 0;
      const signedIn = accountAt(timeline(), ts, sessionId);
      const accountAttribution: AccountAttribution | undefined = signedIn ? { account: signedIn, basis: "profile" } : undefined;
      events.push({
        t: "api", sessionId, requestId: gen.id, model: gen.model, sidechain: false, ts,
        // `.2` is the fresh (uncached) input and `.5` the cache read, already apart, so they enter
        // `Usage` apart and `usageCost` prices the cache at its cached rate.
        usage: { input: gen.input, output: gen.output, cacheRead: gen.cacheRead, cache5m: 0, cache1h: 0 },
        ...(accountAttribution ? { accountAttribution } : {}),
      });
    } catch {
      continue; // a corrupt row skips itself
    }
  }
  return { project, events };
}

// ---- opening a live store ---------------------------------------------------------

/**
 * Run one query pass over a store without ever writing to it.
 *
 * The CLI holds these stores open in WAL mode. A read-only open fails when the write-ahead log still
 * needs replay (no live connection has checkpointed it and a reader may not create the shared-memory
 * file), so the failing store is copied — with its log — into a private directory under `/tmp` and
 * read there; only the copy replays the log, and the copy is deleted whatever the read does.
 */
function readStore<T>(path: string, run: (db: Database) => T): T | undefined {
  try {
    const db = new Database(path, { readonly: true, create: false });
    try {
      // The open alone is not proof the store is readable: a WAL that needs replay fails on the
      // first query. Probe while still outside `run`, whose per-table catches swallow exactly that.
      db.query("SELECT 1 FROM sqlite_master LIMIT 1").all();
      return run(db);
    } finally {
      db.close();
    }
  } catch {
    // fall through to the copy
  }
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join("/tmp", "spendwatch-antigravity-"));
    const copy = join(dir, "conversation.db");
    copyFileSync(path, copy);
    if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${copy}-wal`);
    // The copy opens read-write on purpose: it is the copy's own bytes that replay the log, and the
    // original is never written. It lives in a 0700 directory that this call removes again.
    const db = new Database(copy, { create: false });
    try {
      return run(db);
    } finally {
      db.close();
    }
  } catch {
    return undefined; // unreadable this poll; the next discovery tries again
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

// ---- discovery ---------------------------------------------------------------------

const SETTLED_MS = 2_000;

function stampOf(path: string): string {
  const parts: string[] = [];
  for (const file of [path, `${path}-wal`]) {
    try {
      const stat = statSync(file);
      parts.push(`${stat.size}:${Math.round(stat.mtimeMs)}`);
    } catch {
      parts.push("-");
    }
  }
  return parts.join("|");
}

/** A store written since the window opened (either of its files), or still being settled. */
function fresh(path: string, sinceMs: number): boolean {
  try {
    if (statSync(path).mtimeMs >= sinceMs) return true;
  } catch {
    return false;
  }
  try {
    const wal = statSync(`${path}-wal`).mtimeMs;
    return wal >= sinceMs || Date.now() - wal < SETTLED_MS;
  } catch {
    return false;
  }
}

/**
 * Every home whose `conversations` directory holds `agy` stores: each T3 Antigravity provider
 * directory that exists, then a personal `agy` run's home (`<base>/.gemini/antigravity-cli`).
 * The base is the home directory — which bun resolves once at process start — so a test points
 * `SPENDWATCH_ANTIGRAVITY_HOME` at a directory of its own rather than a developer's real sessions.
 */
export function defaultAntigravityHomes(base = process.env.SPENDWATCH_ANTIGRAVITY_HOME ?? homedir()): string[] {
  const providers = join(base, ".t3", "userdata", "providers", "antigravity");
  const homes: string[] = [];
  try {
    for (const id of readdirSync(providers)) {
      const home = join(providers, id, "antigravity-acp");
      if (existsSync(join(home, "conversations"))) homes.push(home);
    }
  } catch {
    // no T3 providers here
  }
  homes.push(base);
  return [...new Set(homes)];
}

/**
 * One `agy` session per `conversations/<uuid>.db`, its generations as `api` events.
 *
 * The session id is the file name: `agy` calls it the cascade id and repeats it inside every blob.
 * The account comes from the sibling `antigravity-oauth-token` label (the caller's `account`,
 * then the sign-in, then the fixed unknown label — never a guess). GateFox gateway turns run in
 * disposable homes that are deleted with the session, so a store found here can never duplicate a
 * gateway ledger row: no dedupe against the ledger is needed.
 */
export function collectAntigravity(home: string, account: string, sinceMs: number): SourceFile[] {
  const stores = antigravityStoresDirectory(home);
  const dir = join(stores, "conversations");
  const acct = account || antigravityAccountEmail(home) || UNKNOWN_GEMINI_ACCOUNT;
  const files: SourceFile[] = [];
  // Each call is credited to the sign-in its process logged at that time; the file's account is the fallback.
  let timeline: AccountTimeline | undefined;
  const timelineOf = (): AccountTimeline => (timeline ??= readAccountTimeline(join(stores, "log")));
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return files;
  }
  for (const name of names.sort()) {
    if (!name.endsWith(".db") || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (!fresh(path, sinceMs)) continue;
    const sessionId = name.slice(0, -".db".length);
    const read = readStore(path, (db) => conversationEvents(db, sessionId, timelineOf));
    if (!read || read.events.length < 2) continue; // unreadable now, or nothing to bill
    files.push({
      path, key: `antigravity:${sessionId}`, project: read.project, source: "antigravity", account: acct,
      parse: () => [], ctx: null,
      version: () => stampOf(path),
      events: () => read.events,
    });
  }
  return files;
}
