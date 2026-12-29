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

function compressedBuffer(text: string): Buffer {
  const result = spawnSync("zstd", ["-q", "-c"], { input: text });
  if (result.status !== 0 || !Buffer.isBuffer(result.stdout)) throw new Error("zstd test fixture failed");
  return result.stdout;
}

function compressed(path: string, text: string): void {
  writeFileSync(path, compressedBuffer(text));
}

function stubRg(script: string): string {
  const dir = tempDir("spendwatch-rg-stub-");
  const path = join(dir, "rg");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return path;
}

async function withZstdOverride<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
  const saved = process.env.SPENDWATCH_ZSTD_BIN;
  if (value === undefined) delete process.env.SPENDWATCH_ZSTD_BIN;
  else process.env.SPENDWATCH_ZSTD_BIN = value;
  try {
    return await run();
  } finally {
    if (saved === undefined) delete process.env.SPENDWATCH_ZSTD_BIN;
    else process.env.SPENDWATCH_ZSTD_BIN = saved;
  }
}

/** Found before a test empties PATH; a Mac also finds it in Homebrew's own directory. */
const RG = Bun.which("rg") ?? undefined;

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

async function exported(roots: Array<{ path: string; account?: string }>, extra: { rgBin?: string } = {}) {
  const output: string[] = [];
  const stats = await exportCapacityHistory("test-device", { roots, write: (text) => output.push(text), ...extra });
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
      expect(stderr).toContain(`skipped or partly read ${locked}`);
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
      withNoUsableZstd(() => exported([{ path: sessions }], { rgBin: RG })),
    ).rejects.toThrow(/zstd/i);
  });

  test("exports plain files without zstd", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "rollout.jsonl"), quotaLine());

    const result = await withNoUsableZstd(() => exported([{ path: sessions }], { rgBin: RG }));
    expect(result.stats.records).toBe(1);
    expect(result.records).toMatchObject([{ sampledAt: at }]);
  });

  test("throws when ripgrep is killed by a signal", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "rollout.jsonl"), quotaLine());

    await expect(exported([{ path: sessions }], { rgBin: stubRg("#!/bin/sh\nkill -TERM $$\n") })).rejects.toThrow(/killed|signal/i);
  });

  test("throws when ripgrep exits 2 without a parsable per-file skip", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "rollout.jsonl"), quotaLine());

    await expect(exported([{ path: sessions }], { rgBin: stubRg("#!/bin/sh\nexit 2\n") })).rejects.toThrow(/ripgrep exited 2/i);
  });

  test("throws when SPENDWATCH_ZSTD_BIN points at a non-executable file", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex", "sessions");
    mkdirSync(sessions, { recursive: true });
    compressed(join(sessions, "compressed.jsonl.zst"), quotaLine());
    const fake = join(tempDir("spendwatch-fake-zstd-"), "zstd");
    writeFileSync(fake, "not a decoder");
    chmodSync(fake, 0o644);

    await expect(withZstdOverride(fake, () => exported([{ path: sessions }]))).rejects.toThrow(/zstd/i);
  });

  test("throws when a .jsonl.zst is only reachable through a symlinked subdirectory and no zstd is usable", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex", "sessions");
    const real = join(home, "real-archives");
    mkdirSync(sessions, { recursive: true });
    mkdirSync(real, { recursive: true });
    compressed(join(real, "compressed.jsonl.zst"), quotaLine());
    symlinkSync(real, join(sessions, "linked-archives"));

    await expect(
      withNoUsableZstd(() => exported([{ path: sessions }], { rgBin: RG })),
    ).rejects.toThrow(/zstd/i);
  });

  test("logs a truncated archive as partly read without repeating the path in the reason", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "plain.jsonl"), quotaLine());
    const truncated = join(sessions, "truncated.jsonl.zst");
    const full = compressedBuffer(quotaLine());
    writeFileSync(truncated, full.subarray(0, Math.floor(full.length / 2)));

    const { result, stderr } = await withCapturedStderr(() => exported([{ path: sessions }]));
    expect(result.stats.records).toBe(1);
    const line = stderr.split("\n").find((entry) => entry.includes("skipped or partly read"));
    expect(line).toBeDefined();
    expect(line).toContain(truncated);
    expect(line!.slice(line!.indexOf(truncated) + truncated.length)).not.toContain(truncated);
    expect(line!.toLowerCase()).toContain("premature end");
  });

  test("names both corrupt archives and summarizes two skipped files", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "plain.jsonl"), quotaLine());
    const first = join(sessions, "first.jsonl.zst");
    const second = join(sessions, "second.jsonl.zst");
    writeFileSync(first, Buffer.from("garbage one"));
    writeFileSync(second, Buffer.from("garbage two"));

    const { result, stderr } = await withCapturedStderr(() => exported([{ path: sessions }]));
    expect(result.stats.records).toBe(1);
    expect(stderr).toContain(`skipped or partly read ${first}`);
    expect(stderr).toContain(`skipped or partly read ${second}`);
    expect(stderr).toContain("skipped 2 unreadable files");
  });

  test("ignores RIPGREP_CONFIG_PATH because the scan uses --no-config", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "rollout.jsonl"), quotaLine());
    const config = join(tempDir("spendwatch-rg-config-"), "config");
    writeFileSync(config, "--definitely-not-a-real-flag\n");
    const saved = process.env.RIPGREP_CONFIG_PATH;
    process.env.RIPGREP_CONFIG_PATH = config;
    try {
      const result = await exported([{ path: sessions }]);
      expect(result.stats.records).toBe(1);
    } finally {
      if (saved === undefined) delete process.env.RIPGREP_CONFIG_PATH;
      else process.env.RIPGREP_CONFIG_PATH = saved;
    }
  });

  test("throws when ripgrep is missing but rollout files exist", async () => {
    const home = tempDir("spendwatch-capacity-export-");
    const sessions = join(home, ".codex", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "rollout.jsonl"), quotaLine());

    await expect(exported([{ path: sessions }], { rgBin: "" })).rejects.toThrow(/ripgrep/i);
  });
});
