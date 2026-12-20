// Every quota reading a Mac makes reaches the shared coordinator, and the
// dashboard card shows the coordinator's snapshot. Uploaded limits files only
// carry the accounts the uploading Mac can name, so recording here keeps the
// history in step with the card for every account.
import type { Database } from "./database";
import { ensureCapacitySchema, recordCapacitySnapshot } from "./capacity-db";
import { normalizeCodexLimits } from "./limits";
import { ManagedPostgresDatabase } from "./managed/postgres-db";
import type { PollSnapshot } from "./capacity-poll";

const prepared = new WeakSet<Database>();

interface Reading { snapshot: PollSnapshot; atMs: number }
/** Readings accepted while another managed writer held the archive, oldest first. */
const waiting = new WeakMap<Database, Reading[]>();
/** Far more readings than arrive during one upload; beyond that the oldest are dropped. */
const MAX_WAITING_READINGS = 500;
/** Written per accepted reading: each one is a few round trips during which the server answers nothing else. */
const READINGS_PER_WRITE = 20;

/**
 * Appends one coordinator reading to the capacity history; a repeated reading is ignored.
 *
 * An upload can hold the managed archive's writer lock for minutes, and the managed driver blocks
 * the whole server while it waits for a lock. So this never waits: a reading that meets a busy
 * writer stays in memory, and the next accepted readings write it once the archive is free.
 */
export function recordPollReading(db: Database, snapshot: PollSnapshot, nowMs = Date.now()): number {
  if (!(db instanceof ManagedPostgresDatabase)) return writeReading(db, { snapshot, atMs: nowMs });
  const readings = [...(waiting.get(db) ?? []), { snapshot, atMs: nowMs }].slice(-MAX_WAITING_READINGS);
  const batch = readings.slice(0, READINGS_PER_WRITE);
  // Dropped from the queue first: a reading that cannot be written must not block the ones after it.
  waiting.set(db, readings.slice(batch.length));
  let rows = 0;
  try {
    const free = db.tryTransactionNonblocking(() => {
      for (const reading of batch) rows += writeReading(db, reading);
    });
    if (!free) waiting.set(db, readings);
  } catch (error) {
    prepared.delete(db); // The schema was prepared inside the transaction that rolled back.
    throw error;
  }
  return rows;
}

function writeReading(db: Database, { snapshot, atMs }: Reading): number {
  if (!prepared.has(db)) {
    ensureCapacitySchema(db);
    prepared.add(db);
  }
  const accounts = normalizeCodexLimits([snapshot]).map((account) => ({
    ...account,
    devices: account.devices.length ? account.devices : ["coordinator"],
  }));
  return recordCapacitySnapshot(db, accounts, { collectedAt: atMs }).rows;
}
