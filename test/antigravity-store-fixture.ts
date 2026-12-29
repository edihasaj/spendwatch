// The `agy` store encoder shared by the Antigravity collector tests. The encoder is the test's half of the format
// (docs/gemini.md); every store built here is made from it, so a fixture and the reader cannot drift apart silently.
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

// ---- protobuf encoder (the test's half of the format) ------------------------------

const varint = (n: number | bigint): number[] => {
  const out: number[] = [];
  let value = BigInt(n);
  do {
    let byte = Number(value & 0x7fn);
    value >>= 7n;
    if (value) byte |= 0x80;
    out.push(byte);
  } while (value);
  return out;
};
export const tag = (field: number, wire: number) => varint((field << 3) | wire);
const iv = (field: number, n: number) => [...tag(field, 0), ...varint(n)];
const ib = (field: number, bytes: number[]) => [...tag(field, 2), ...varint(bytes.length), ...bytes];
const it = (field: number, text: string) => ib(field, [...new TextEncoder().encode(text)]);
export const ts = (sec: number, nanos = 0) => [...iv(1, sec), ...iv(2, nanos)];

/**
 * One `gen_metadata.data` blob: {4: turn id, 1: {4: usage (7: response id), 19: model, 20: labels}, 3: {28: model}}.
 * `response` defaults to the turn id; `null` leaves it out.
 */
export function genBlob(options: {
  id: string;
  response?: string | null;
  lastStep?: number;
  model?: string;
  altModel?: string;
  input?: number;
  cache?: number;
  output?: number;
  split?: [number, number];
}): Uint8Array {
  const usage: number[] = [];
  if (options.input !== undefined) usage.push(...iv(2, options.input));
  if (options.cache !== undefined) usage.push(...iv(5, options.cache));
  if (options.output !== undefined) usage.push(...iv(3, options.output));
  if (options.split) usage.push(...iv(9, options.split[0]), ...iv(10, options.split[1]));
  const response = options.response === undefined ? options.id : options.response;
  if (response !== null) usage.push(...it(7, response));
  const inner: number[] = [];
  if (usage.length) inner.push(...ib(4, usage));
  if (options.model !== undefined) inner.push(...it(19, options.model));
  if (options.lastStep !== undefined) {
    inner.push(...ib(20, [...it(1, "used_claude"), ...it(2, "false")]));
    inner.push(...ib(20, [...it(1, "last_step_index"), ...it(2, String(options.lastStep))]));
  }
  const blob: number[] = [];
  if (options.altModel !== undefined) blob.push(...ib(3, it(28, options.altModel)));
  blob.push(...it(4, options.id));
  if (inner.length) blob.push(...ib(1, inner));
  return new Uint8Array(blob);
}

/** One `steps.metadata` blob: {12: generation id, 1: timestamp}. */
export function stepBlob(genId: string, sec: number, nanos = 0): Uint8Array {
  return new Uint8Array([...ib(1, ts(sec, nanos)), ...it(12, genId)]);
}

/** The `trajectory_metadata_blob` row: {2: created, 7: workspace URI(s), or 1: {1: URI}}. */
export function trajBlob(options: { workspace?: string; uriInField1?: boolean; createdSec?: number }): Uint8Array {
  const parts: number[] = [];
  if (options.createdSec !== undefined) parts.push(...ib(2, ts(options.createdSec)));
  if (options.workspace) {
    const uri = `file://${options.workspace}`;
    parts.push(...(options.uriInField1 ? ib(1, it(1, uri)) : it(7, uri)));
  }
  return new Uint8Array(parts);
}

export interface StoreOptions {
  gens: Array<{ idx: number; blob: Uint8Array }>;
  steps?: Array<{ gen: string; sec: number; nanos?: number }>;
  traj?: Uint8Array;
  /** Leave the rows in the write-ahead log, without its shared-memory file, so the reader must copy the store. */
  keepWal?: boolean;
}

export function makeStore(path: string, options: StoreOptions): void {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INT)");
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB)");
  db.exec("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY DEFAULT 'main', data BLOB)");
  const gen = db.query("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)");
  for (const row of options.gens) gen.run(row.idx, row.blob, row.blob.length);
  const step = db.query("INSERT INTO steps (idx, metadata) VALUES (?, ?)");
  (options.steps ?? []).forEach((entry, index) => step.run(index, stepBlob(entry.gen, entry.sec, entry.nanos)));
  if (options.traj) db.query("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(options.traj);
  // Taken while the store is open: only Apple's SQLite leaves the log behind on close, the others fold it in and delete it.
  const logged = options.keepWal ? ["", "-wal"].map((suffix) => [`${path}${suffix}`, readFileSync(`${path}${suffix}`)] as const) : [];
  db.close();
  for (const suffix of ["-wal", "-shm"]) if (existsSync(`${path}${suffix}`)) rmSync(`${path}${suffix}`);
  for (const [file, bytes] of logged) writeFileSync(file, bytes);
}
