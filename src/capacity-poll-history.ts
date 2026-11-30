// Every quota reading a Mac makes reaches the shared coordinator, and the
// dashboard card shows the coordinator's snapshot. Uploaded limits files only
// carry the accounts the uploading Mac can name, so recording here keeps the
// history in step with the card for every account.
import type { Database } from "./database";
import { ensureCapacitySchema, recordCapacitySnapshot } from "./capacity-db";
import { normalizeCodexLimits } from "./limits";
import type { PollSnapshot } from "./capacity-poll";

const prepared = new WeakSet<Database>();

/** Appends one coordinator reading to the capacity history; a repeated reading is ignored. */
export function recordPollReading(db: Database, snapshot: PollSnapshot, nowMs = Date.now()): number {
  if (!prepared.has(db)) {
    ensureCapacitySchema(db);
    prepared.add(db);
  }
  const accounts = normalizeCodexLimits([snapshot]).map((account) => ({
    ...account,
    devices: account.devices.length ? account.devices : ["coordinator"],
  }));
  return recordCapacitySnapshot(db, accounts, { collectedAt: nowMs }).rows;
}
