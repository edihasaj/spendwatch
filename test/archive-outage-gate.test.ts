import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ARCHIVE_OUTAGE_REPORT_INTERVAL_MS,
  ARCHIVE_OUTAGE_REPORT_THRESHOLD,
  recordArchiveFailure,
  recordArchiveSuccess,
} from "../src/archive-outage-gate";
import { tempDir } from "./tmp";

// Each CLI command is its own process, launched about once a minute, so the count that
// decides whether a transient archive failure is worth a `spendwatch.cli.archive-unavailable`
// warning has to live on disk under SPENDWATCH_SERVER_ROOT. These cases pin the cadence:
// an isolated blip that recovers never reports, a sustained outage reports from the third
// consecutive failure and then at most once per interval, and a state file that cannot be
// trusted costs an early report instead of suppressing a real outage.
//
// Every case drives the clock explicitly, so no case waits 30 minutes and none can drift.

const STATE_FILE = ".archive-outage.json";
const T0 = 1_800_000_000_000; // fixed epoch; each case names its own offsets from it
const MINUTE = 60_000;

const statePath = (root: string) => join(root, STATE_FILE);
const readState = (root: string) => JSON.parse(readFileSync(statePath(root), "utf8")) as
  { consecutive: number; lastReportedAt: number | null };

/** The env the real entrypoint sets, restored after the case. */
function withRoot(root: string | undefined, run: () => void): void {
  const previous = process.env.SPENDWATCH_SERVER_ROOT;
  if (root === undefined) delete process.env.SPENDWATCH_SERVER_ROOT;
  else process.env.SPENDWATCH_SERVER_ROOT = root;
  try { run(); } finally {
    if (previous === undefined) delete process.env.SPENDWATCH_SERVER_ROOT;
    else process.env.SPENDWATCH_SERVER_ROOT = previous;
  }
}

describe("archive outage gate", () => {
  test("the policy constants are the published ones", () => {
    expect(ARCHIVE_OUTAGE_REPORT_THRESHOLD).toBe(3);
    expect(ARCHIVE_OUTAGE_REPORT_INTERVAL_MS).toBe(30 * MINUTE);
  });

  test("an isolated blip between scheduled runs never reports", () => {
    const root = tempDir("spendwatch-outage-blip-");
    expect(recordArchiveFailure(root, T0)).toBe(false);
    recordArchiveSuccess(root);
    // A minute later the next run hits the archive again: still the first of a new streak.
    expect(recordArchiveFailure(root, T0 + MINUTE)).toBe(false);
  });

  test("the third consecutive failure reports and records when it did", () => {
    const root = tempDir("spendwatch-outage-escalate-");
    expect(recordArchiveFailure(root, T0)).toBe(false);
    expect(recordArchiveFailure(root, T0 + MINUTE)).toBe(false);
    expect(recordArchiveFailure(root, T0 + 2 * MINUTE)).toBe(true);
    expect(readState(root)).toEqual({ consecutive: 3, lastReportedAt: T0 + 2 * MINUTE });
    // Atomic staging leaves no half-written file behind for the next process to read.
    expect(readdirSync(root)).toEqual([STATE_FILE]);
  });

  test("a continuing outage is reminded at most once per interval", () => {
    const root = tempDir("spendwatch-outage-reminder-");
    recordArchiveFailure(root, T0);
    recordArchiveFailure(root, T0 + MINUTE);
    expect(recordArchiveFailure(root, T0 + 2 * MINUTE)).toBe(true);
    const reportedAt = T0 + 2 * MINUTE;
    // The scheduled runs keep failing every minute and stay quiet inside the window.
    expect(recordArchiveFailure(root, reportedAt + ARCHIVE_OUTAGE_REPORT_INTERVAL_MS - 1)).toBe(false);
    // Once the window closes the outage says so again rather than going quiet.
    expect(recordArchiveFailure(root, reportedAt + ARCHIVE_OUTAGE_REPORT_INTERVAL_MS)).toBe(true);
    expect(readState(root)).toEqual({
      consecutive: 5, lastReportedAt: reportedAt + ARCHIVE_OUTAGE_REPORT_INTERVAL_MS,
    });
  });

  test("a success deletes the count and re-arms the full threshold", () => {
    const root = tempDir("spendwatch-outage-reset-");
    recordArchiveFailure(root, T0);
    recordArchiveFailure(root, T0 + MINUTE);
    expect(recordArchiveFailure(root, T0 + 2 * MINUTE)).toBe(true);
    recordArchiveSuccess(root);
    expect(existsSync(statePath(root))).toBe(false);
    // Recovery is not a shortcut: the next outage pays the threshold again from zero.
    expect(recordArchiveFailure(root, T0 + 3 * MINUTE)).toBe(false);
    expect(recordArchiveFailure(root, T0 + 4 * MINUTE)).toBe(false);
    expect(recordArchiveFailure(root, T0 + 5 * MINUTE)).toBe(true);
  });

  test("a success with no state file is a no-op and never throws", () => {
    const root = tempDir("spendwatch-outage-noop-");
    expect(() => recordArchiveSuccess(root)).not.toThrow();
    expect(readdirSync(root)).toEqual([]);
  });

  test("state that cannot be trusted is treated as no history", () => {
    for (const stored of [
      "{ not json",
      "",
      "null",
      "[]",
      '"three"',
      JSON.stringify({ consecutive: "3", lastReportedAt: null }),
      JSON.stringify({ consecutive: -1, lastReportedAt: null }),
      JSON.stringify({ consecutive: Number.NaN, lastReportedAt: null }),
      JSON.stringify({ consecutive: 3, lastReportedAt: "yesterday" }),
      JSON.stringify({ consecutive: 3 }),
    ]) {
      const root = tempDir("spendwatch-outage-corrupt-");
      writeFileSync(statePath(root), stored, { mode: 0o600 });
      // Corrupt history cannot carry an outage over the threshold, so nothing reports yet.
      expect(recordArchiveFailure(root, T0)).toBe(false);
      // ...and the bad value is replaced by a state the next process can read.
      expect(readState(root)).toEqual({ consecutive: 1, lastReportedAt: null });
    }
  });

  test("an unreadable root still decides instead of throwing", () => {
    // A file where the state file should be cannot be read or replaced atomically; the
    // retry path must not become a crash, and it errs toward reporting.
    const root = tempDir("spendwatch-outage-unreadable-");
    writeFileSync(statePath(root), "x", { mode: 0o600 });
    expect(() => recordArchiveFailure(root, T0)).not.toThrow();
    expect(() => recordArchiveSuccess(root)).not.toThrow();
  });

  test("without a server root every failure reports and nothing is written", () => {
    const root = tempDir("spendwatch-outage-unset-");
    for (const missing of [undefined, ""]) {
      withRoot(missing, () => {
        for (const offset of [0, MINUTE, 2 * MINUTE, 3 * MINUTE, 4 * MINUTE]) {
          expect(recordArchiveFailure(missing, T0 + offset)).toBe(true);
        }
        // Nothing was counted anywhere: a root we can inspect stays empty.
        expect(readdirSync(root)).toEqual([]);
        // The same through the default argument, which is how the entrypoint calls it.
        expect(recordArchiveFailure()).toBe(true);
        expect(() => recordArchiveSuccess()).not.toThrow();
        expect(readdirSync(root)).toEqual([]);
      });
    }
  });

  test("the root defaults to SPENDWATCH_SERVER_ROOT", () => {
    const root = tempDir("spendwatch-outage-env-");
    withRoot(root, () => {
      expect(recordArchiveFailure(undefined, T0)).toBe(false);
      expect(recordArchiveFailure(undefined, T0 + MINUTE)).toBe(false);
      expect(recordArchiveFailure(undefined, T0 + 2 * MINUTE)).toBe(true);
      expect(existsSync(statePath(root))).toBe(true);
      recordArchiveSuccess();
      expect(existsSync(statePath(root))).toBe(false);
    });
  });
});
