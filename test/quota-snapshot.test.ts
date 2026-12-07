import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractQuotaRows, writeQuotaSnapshot } from "../src/quota-snapshot";

describe("quota-snapshot", () => {
  test("extracts only redacted profile, remainingPercent, and updatedAt", () => {
    const rows = extractQuotaRows([
      {
        account: "acct_secret",
        usage: {
          profile: "primary",
          accountEmail: "secret@example.com",
          updatedAt: "2026-12-06T23:30:00.000Z",
          primary: { usedPercent: 25 },
          secondary: { usedPercent: 60 },
          tertiary: null,
          credits: { balance: 42 },
        },
      },
      {
        usage: {
          profile: "secondary",
          updatedAt: "2026-12-06T23:30:00.000Z",
          primary: { usedPercent: 0 },
        },
      },
    ]);
    expect(rows).toEqual([
      { profile: "primary", remainingPercent: 40, updatedAt: "2026-12-06T23:30:00.000Z" },
      { profile: "secondary", remainingPercent: 100, updatedAt: "2026-12-06T23:30:00.000Z" },
    ]);
  });

  test("writes atomic per-provider file and skips empty results without clobbering", () => {
    const dir = mkdtempSync(join(tmpdir(), "spendwatch-quota-snap-"));
    try {
      const written = writeQuotaSnapshot(
        "gemini",
        [
          {
            usage: {
              profile: "secondary",
              accountEmail: "private@example.com",
              updatedAt: "2026-12-06T23:30:00.000Z",
              primary: { usedPercent: 10 },
            },
          },
        ],
        { dir, now: Date.parse("2026-12-06T23:30:01.000Z") },
      );
      expect(written?.rows).toHaveLength(1);
      const path = join(dir, "gemini.json");
      expect(existsSync(path)).toBe(true);
      const raw = readFileSync(path, "utf8");
      expect(raw).not.toContain("private@example.com");
      const parsed = JSON.parse(raw);
      expect(parsed).toEqual({
        version: 1,
        provider: "gemini",
        writtenAt: "2026-12-06T23:30:01.000Z",
        rows: [{ profile: "secondary", remainingPercent: 90, updatedAt: "2026-12-06T23:30:00.000Z" }],
      });

      // Transient failure returning [] must keep the existing snapshot intact.
      expect(writeQuotaSnapshot("gemini", [], { dir })).toBeUndefined();
      expect(JSON.parse(readFileSync(path, "utf8")).rows).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves missing profile with original updatedAt on partial poll and prunes rows older than 24h", () => {
    const dir = mkdtempSync(join(tmpdir(), "spendwatch-quota-partial-"));
    try {
      const t0 = Date.parse("2026-12-06T12:00:00.000Z");
      writeQuotaSnapshot(
        "claude",
        [
          { usage: { profile: "secondary", updatedAt: "2026-12-06T12:00:00.000Z", primary: { usedPercent: 20 } } },
          { usage: { profile: "tertiary", updatedAt: "2026-12-06T12:00:00.000Z", primary: { usedPercent: 40 } } },
        ],
        { dir, now: t0 },
      );

      // Next poll only returns secondary; tertiary must be preserved with its original updatedAt.
      const t1 = Date.parse("2026-12-06T12:10:00.000Z");
      const partial = writeQuotaSnapshot(
        "claude",
        [{ usage: { profile: "secondary", updatedAt: "2026-12-06T12:10:00.000Z", primary: { usedPercent: 25 } } }],
        { dir, now: t1 },
      );
      expect(partial?.rows).toEqual([
        { profile: "secondary", remainingPercent: 75, updatedAt: "2026-12-06T12:10:00.000Z" },
        { profile: "tertiary", remainingPercent: 60, updatedAt: "2026-12-06T12:00:00.000Z" },
      ]);

      // After >24h without seeing tertiary, it is pruned cleanly.
      const t2 = Date.parse("2026-12-07T13:00:00.000Z");
      const pruned = writeQuotaSnapshot(
        "claude",
        [{ usage: { profile: "secondary", updatedAt: "2026-12-07T13:00:00.000Z", primary: { usedPercent: 10 } } }],
        { dir, now: t2 },
      );
      expect(pruned?.rows).toEqual([
        { profile: "secondary", remainingPercent: 90, updatedAt: "2026-12-07T13:00:00.000Z" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("extracts the longest pacing window (weekly over 5h) without leaking PII", () => {
    const rows = extractQuotaRows([
      {
        usage: {
          profile: "tertiary",
          accountEmail: "secret@example.com",
          updatedAt: "2026-12-06T23:30:00.000Z",
          primary: { usedPercent: 7, windowMinutes: 300, resetsAt: "2026-12-07T04:30:00.000Z" },
          secondary: { usedPercent: 37, windowMinutes: 10080, resetsAt: "2026-12-11T09:00:00.000Z" },
        },
      },
    ]);
    expect(rows).toEqual([
      {
        profile: "tertiary",
        remainingPercent: 63,
        updatedAt: "2026-12-06T23:30:00.000Z",
        paceWindow: { usedPercent: 37, windowMinutes: 10080, resetsAt: "2026-12-11T09:00:00.000Z" },
      },
    ]);
  });

  test("splits Antigravity gemini and partner (Claude & GPT) buckets into separate rows", () => {
    const rows = extractQuotaRows([
      {
        usage: {
          profile: "primary",
          updatedAt: "2026-12-07T01:20:00.000Z",
          primary: { usedPercent: 13.65, windowMinutes: 300, resetsAt: "2026-12-07T03:49:15.000Z" },
          secondary: { usedPercent: 0, windowMinutes: 300 },
          tertiary: { usedPercent: 4.24, windowMinutes: 10080, resetsAt: "2026-12-13T02:39:39.000Z" },
          buckets: [
            { family: "antigravity-gemini", usedPercent: 13.65, windowMinutes: 300, resetsAt: "2026-12-07T03:49:15.000Z" },
            { family: "antigravity-gemini", usedPercent: 4.24, windowMinutes: 10080, resetsAt: "2026-12-13T02:39:39.000Z" },
            { family: "antigravity-partner", usedPercent: 0, windowMinutes: 300 },
            { family: "antigravity-partner", usedPercent: 0, windowMinutes: 10080 },
          ],
        },
      },
    ]);
    expect(rows).toEqual([
      {
        profile: "primary",
        remainingPercent: 86.35,
        updatedAt: "2026-12-07T01:20:00.000Z",
        paceWindow: { usedPercent: 4.24, windowMinutes: 10080, resetsAt: "2026-12-13T02:39:39.000Z" },
      },
      {
        profile: "primary-partner",
        remainingPercent: 100,
        updatedAt: "2026-12-07T01:20:00.000Z",
      },
    ]);
  });
});
