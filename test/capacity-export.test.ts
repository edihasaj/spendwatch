import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exportCapacityHistory } from "../src/capacity-export";
import { tempDir } from "./tmp";

const at = "2026-10-19T12:00:00.000Z";

function quotaLine(sampledAt = at): string {
  return JSON.stringify({
    timestamp: sampledAt,
    payload: {
      rate_limits: {
        limit_id: "codex",
        plan_type: "pro",
        primary: { used_percent: 42, window_minutes: 300, resets_at: 1_792_408_000 },
      },
    },
  }) + "\n";
}

function compressed(path: string, text: string): void {
  const result = spawnSync("zstd", ["-q", "-c"], { input: text });
  if (result.status !== 0 || !Buffer.isBuffer(result.stdout)) throw new Error("zstd test fixture failed");
  writeFileSync(path, result.stdout);
}

async function withNoUsableZstd<T>(run: () => Promise<T>): Promise<T> {
  const savedZstd = process.env.SPENDWATCH_ZSTD_BIN;
  const savedPath = process.env.PATH;
  process.env.SPENDWATCH_ZSTD_BIN = "/nonexistent/zstd";
  process.env.PATH = join(tempDir("spendwatch-empty-path-"), "no-zstd-here");
  try {
    return await run();
  } finally {
    if (savedZstd === undefined) delete process.env.SPENDWATCH_ZSTD_BIN;
    else process.env.SPENDWATCH_ZSTD_BIN = savedZstd;
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
}

async function withCapturedStderr<T>(run: () => Promise<T>): Promise<{ result: T; stderr: string }> {
  const lines: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: any) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: await run(), stderr: lines.join("") };
  } finally {
    process.stderr.write = original;
  }
}

async function exported(roots: Array<{ path: string; account?: string }>) {
  const output: string[] = [];
  const stats = await exportCapacityHistory("test-device", { roots, write: (text) => output.push(text) });
  const records = output.join("").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { stats, records };
}

describe("Codex quota history export", () => {
  test("never backfills a default profile's historical quota with the current login", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { id_token: "header.eyJlbWFpbCI6IndvcmtAZXhhbXBsZS5jb20ifQ.signature" } }));
    writeFileSync(join(sessions, "rollout.jsonl"), quotaLine());

    const first = await exported([{ path: sessions }]);
    writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { id_token: "header.eyJlbWFpbCI6InBlcnNvbmFsQGV4YW1wbGUuY29tIn0.signature" } }));
    const afterLoginChange = await exported([{ path: sessions }]);

    expect(first.records).toMatchObject([{ account: "Unknown Codex account", sampledAt: at }]);
    expect(afterLoginChange.records).toMatchObject([{ account: "Unknown Codex account", sampledAt: at }]);
  });

  test("scans an archive reached through a live and archived root once", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex", "sessions");
    const archive = join(home, ".codex", "archived_sessions");
    mkdirSync(sessions, { recursive: true });
    mkdirSync(archive, { recursive: true });
    writeFileSync(join(archive, "rollout.jsonl"), quotaLine());

    const result = await exported([{ path: sessions }, { path: archive }]);
    expect(result.stats.records).toBe(1);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({ account: "Unknown Codex account", sampledAt: at });
  });

  test("deduplicates a symlinked archive root by its canonical path", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex", "sessions");
    const archive = join(home, ".codex", "archived_sessions");
    const copiedArchive = join(home, ".codex-copy", "archived_sessions");
    mkdirSync(sessions, { recursive: true });
    mkdirSync(archive, { recursive: true });
    mkdirSync(join(home, ".codex-copy"), { recursive: true });
    symlinkSync(archive, copiedArchive);
    writeFileSync(join(archive, "rollout.jsonl"), quotaLine());

    const result = await exported([{ path: sessions }, { path: copiedArchive }]);
    expect(result.stats.records).toBe(1);
    expect(result.records).toHaveLength(1);
  });

  test("keeps a named profile as an explicit unverified label", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex-primary", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "rollout.jsonl"), quotaLine());

    const result = await exported([{ path: sessions }]);
    expect(result.records).toMatchObject([{ account: "Codex profile: primary (unverified)" }]);
  });

  test("exports compressed .jsonl.zst rollouts alongside plain ones", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex", "sessions");
    mkdirSync(sessions, { recursive: true });
    const newer = "2026-10-20T12:00:00.000Z";
    writeFileSync(join(sessions, "plain.jsonl"), quotaLine());
    compressed(join(sessions, "compressed.jsonl.zst"), quotaLine(newer));

    const result = await exported([{ path: sessions }]);
    expect(result.stats.records).toBe(2);
    expect(result.stats.lastAt).toBe(newer);
    expect(result.records.map((record) => record.sampledAt).sort()).toEqual([at, newer].sort());
  });

  test("skips a corrupt .jsonl.zst and exports the valid one", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex", "sessions");
    mkdirSync(sessions, { recursive: true });
    compressed(join(sessions, "valid.jsonl.zst"), quotaLine());
    const corrupt = join(sessions, "corrupt.jsonl.zst");
    writeFileSync(corrupt, Buffer.from("not a zstd stream at all"));

    const { result, stderr } = await withCapturedStderr(() => exported([{ path: sessions }]));
    expect(result.stats.records).toBe(1);
    expect(result.records).toMatchObject([{ sampledAt: at }]);
    expect(stderr).toContain(corrupt);
    expect(stderr.toLowerCase()).toContain("skip");
  });

  test("names a rollout it cannot open instead of dropping it silently", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "readable.jsonl"), quotaLine());
    const locked = join(sessions, "locked.jsonl");
    writeFileSync(locked, quotaLine("2026-10-21T12:00:00.000Z"));
    chmodSync(locked, 0o000);
    try {
      const { result, stderr } = await withCapturedStderr(() => exported([{ path: sessions }]));
      expect(result.records).toMatchObject([{ sampledAt: at }]);
      expect(stderr).toContain(`skipped ${locked}`);
      expect(stderr).toContain("skipped 1 unreadable file");
    } finally {
      chmodSync(locked, 0o600);
    }
  });

  test("throws when compressed rollouts exist but no usable zstd is available", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex", "sessions");
    mkdirSync(sessions, { recursive: true });
    compressed(join(sessions, "compressed.jsonl.zst"), quotaLine());

    await expect(
      withNoUsableZstd(() => exported([{ path: sessions }])),
    ).rejects.toThrow(/zstd/i);
  });

  test("exports plain files without zstd", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "rollout.jsonl"), quotaLine());

    const result = await withNoUsableZstd(() => exported([{ path: sessions }]));
    expect(result.stats.records).toBe(1);
    expect(result.records).toMatchObject([{ sampledAt: at }]);
  });
});
