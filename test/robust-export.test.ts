import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { build, reportsByPeriod } from "../src/build";
import { rollingDays, monthPeriod } from "../src/periods";
import { writeMonthlySpend, loadMonthlySpend } from "../src/spend-history";
import type { Report } from "../src/aggregate";
import { jobFailureLine, quotaFailureLine, safeReason, scrubText, skippedRolloutsLine } from "../src/job-log";
import { historyLines } from "../src/capacity-db";
import { gzipSync } from "node:zlib";
import { tempDir } from "./tmp";

const saved = { config: process.env.SPENDWATCH_CONFIG, source: process.env.SPENDWATCH_GATEWAY_SOURCE };
afterEach(() => {
  for (const [k, v] of [["SPENDWATCH_CONFIG", saved.config], ["SPENDWATCH_GATEWAY_SOURCE", saved.source]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

const AT = Date.parse("2026-12-20T10:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /;

describe("job log lines", () => {
  test("failures start with ISO 8601 time and name provider, account, step and reason", () => {
    const line = jobFailureLine({ provider: "codex", account: "work@example.com", step: "capacity read", status: 429, now: () => AT });
    expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z codex capacity read failed account=work@example\.com: HTTP 429$/);
    expect(safeReason(new Error("request timed out"))).toBe("timeout");
    expect(safeReason(new Error("Bearer secret-token-12345 expired"))).toBe("Bearer [redacted] expired");
  });

  test("quota read lines keep the wording scripts match, with a time and no secret", () => {
    const line = quotaFailureLine("claude", {
      reason: "unauthenticated", email: "a@example.com", message: "Bearer abc.def.ghi rejected", status: 401,
    }, () => AT);
    expect(line).toBe("2026-12-20T10:00:00.000Z claude capacity unauthenticated for a@example.com: Bearer [redacted] rejected (HTTP 401)");
    // export.sh greps this text in the stderr of `capacity-current --provider claude`.
    expect(line).toContain("claude capacity unauthenticated");
  });

  test("a secret is removed and its key name stays; ordinary words are untouched", () => {
    expect(scrubText("refresh token=abc123 rejected, api-key: k-1")).toBe("refresh token=[redacted] rejected, api-key=[redacted]");
    expect(scrubText("key sk-abcdefgh12345 and gho_abcdefgh12345")).toBe("key [redacted] and [redacted]");
    expect(scrubText("token expired, skipped-everything")).toBe("token expired, skipped-everything");
    const line = jobFailureLine({ provider: "codex", account: "a@example.com\nforged line", step: "x", message: "no", now: () => AT });
    expect(line).not.toContain("\n");
  });

  test("the export summary counts distinct skipped files with a time", () => {
    expect(skippedRolloutsLine(2, () => AT)).toMatch(STAMP);
    expect(skippedRolloutsLine(2, () => AT)).toContain("skipped 2 unreadable or malformed rollout file(s)");
  });
});

/** A Codex rollout with `calls` token records, dated inside December 2026. */
function rolloutText(calls: number): string {
  const lines = [JSON.stringify({ timestamp: "2026-12-10T10:00:00Z", type: "session_meta", payload: { id: "s1" } })];
  for (let i = 0; i < calls; i++) {
    lines.push(JSON.stringify({ timestamp: "2026-12-10T10:00:01Z", type: "token_usage_record", payload: { response_id: `r${i}`, usage: { input_tokens: 10, output_tokens: 5 } } }));
  }
  return lines.join("\n") + "\n";
}

function configure(root: string, sessions: string): void {
  writeFileSync(join(root, "config.json"), JSON.stringify([{ agent: "codex", path: sessions }]));
  process.env.SPENDWATCH_CONFIG = join(root, "config.json");
  process.env.SPENDWATCH_GATEWAY_SOURCE = "off";
  process.env.SPENDWATCH_CODEX_DECODED_CACHE = join(root, "decoded-cache");
}

describe("skipped Codex rollouts", () => {
  test("one corrupt compressed and one malformed rollout do not abort the export, and each is logged by name", () => {
    const root = tempDir("spendwatch-robust-rollouts-");
    const sessions = join(root, "sessions");
    mkdirSync(sessions, { recursive: true });
    const now = Date.now();
    const good = join(sessions, "rollout-2026-12-20T10-00-00-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl");
    writeFileSync(good, JSON.stringify({ timestamp: iso(now - 1000), type: "session_meta", payload: { id: "s1" } }) + "\n"
      + JSON.stringify({ timestamp: iso(now - 1000), type: "token_usage_record", payload: { response_id: "r1", usage: { input_tokens: 10, output_tokens: 5 } } }) + "\n");
    const badZst = join(sessions, "rollout-2026-12-20T10-01-00-bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl.zst");
    writeFileSync(badZst, "not a zstd archive");
    const malformed = join(sessions, "rollout-2026-12-20T10-02-00-cccccccc-cccc-cccc-dddd-eeeeeeeeeeee.jsonl");
    writeFileSync(malformed, JSON.stringify({ timestamp: iso(now - 1000), ordinal: 0, type: "session_meta", payload: { id: "bad", history_mode: "paginated", subagent_history_start_ordinal: 1 } }) + "\nnot json\n");
    configure(root, sessions);
    const errors: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((line: unknown) => { errors.push(String(line)); });
    const options = { agents: new Set(["codex"]), top: 5 };
    let built: ReturnType<typeof build>;
    try {
      built = build(options, [rollingDays(now, 30)]);
    } finally {
      spy.mockRestore();
    }
    const codex = built.statuses.find((s) => s.id === "codex")!;
    expect(codex.skipped?.map((s) => s.path).sort()).toContain(badZst);
    expect(built.skipped.map((s) => s.path)).toContain(malformed);
    const rows = [...reportsByPeriod(built, options).values()].flat();
    expect(rows.find((r) => r.source === "codex")?.apiCalls).toBe(1);
    // Every skipped file is named, with its reason and a time, on its own line.
    expect(errors.some((l) => STAMP.test(l) && l.includes("read rollout file rollout-2026-12-20T10-02-00-") && l.includes(" failed"))).toBe(true);
    expect(errors.some((l) => l.includes("rollout-2026-12-20T10-01-00-"))).toBe(true);
  });

  test("another source that cannot be read still stops the export", () => {
    const root = tempDir("spendwatch-robust-other-source-");
    const project = join(root, "projects", "-Users-me-app");
    mkdirSync(project, { recursive: true });
    const transcript = join(project, "11111111-2222-3333-4444-555555555555.jsonl");
    writeFileSync(transcript, "{}\n");
    writeFileSync(join(root, "config.json"), JSON.stringify([{ agent: "claude", path: join(root, "projects") }]));
    process.env.SPENDWATCH_CONFIG = join(root, "config.json");
    process.env.SPENDWATCH_GATEWAY_SOURCE = "off";
    chmodSync(transcript, 0o000);
    try {
      expect(() => build({ agents: new Set(["claude"]), top: 5 }, [rollingDays(Date.now(), 30)])).toThrow(/EACCES|permission/i);
    } finally { chmodSync(transcript, 0o600); }
  });

  test("a truncated archive that once read fully never lowers the stored month", () => {
    const root = tempDir("spendwatch-robust-archive-");
    const sessions = join(root, "sessions");
    mkdirSync(sessions, { recursive: true });
    const file = join(sessions, "rollout-2026-12-10T10-00-00-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl.zst");
    configure(root, sessions);
    const archive = join(root, "archive.db");
    const period = monthPeriod("2026-12");
    const exportOnce = (generatedAt: number) => {
      const options = { agents: new Set(["codex"]), top: 5 };
      const built = build(options, [period]);
      const reports = [...reportsByPeriod(built, options).values()].flat();
      writeMonthlySpend(archive, reports, { generatedAt });
      return { built, reports };
    };
    const zst = spawnSync("zstd", ["-q", "-c"], { input: rolloutText(2) });
    expect(zst.status).toBe(0);
    writeFileSync(file, zst.stdout);
    exportOnce(1000);
    expect(loadMonthlySpend(archive)[0]!.calls).toBe(2);
    // The archive is now cut short. Its decoder fails, so the export skips the file and reports it, and this
    // export counts no call from it. The archive refuses a month with fewer observed calls, so the total stays.
    writeFileSync(file, zst.stdout.subarray(0, Math.floor(zst.stdout.length / 2)));
    const second = exportOnce(2000);
    expect(second.built.statuses.flatMap((st) => st.skipped ?? []).map((s) => s.path)).toContain(file);
    expect(second.reports.reduce((sum, r) => sum + r.apiCalls, 0)).toBe(0);
    expect(loadMonthlySpend(archive)[0]!.calls).toBe(2);
  });
});

describe("streaming history import", () => {
  test("historyLines yields identical lines for plain and gzipped files", async () => {
    const dir = tempDir("spendwatch-robust-history-");
    const plain = join(dir, "h.jsonl");
    writeFileSync(plain, '{"a":1}\n{"a":2}');
    const gz = join(dir, "h.jsonl.gz");
    writeFileSync(gz, gzipSync('{"a":1}\n{"a":2}\n'));
    expect(await Array.fromAsync(historyLines(plain))).toEqual(['{"a":1}', '{"a":2}']);
    expect(await Array.fromAsync(historyLines(gz))).toEqual(['{"a":1}', '{"a":2}']);
  });

  test("a character split between two 64 KiB reads is decoded whole", async () => {
    const dir = tempDir("spendwatch-robust-utf8-");
    const file = join(dir, "h.jsonl");
    // 65535 ASCII bytes, then the two bytes of "é": the character straddles the first read boundary.
    writeFileSync(file, "x".repeat(65535) + "é\n{\"a\":2}\n");
    expect(await Array.fromAsync(historyLines(file))).toEqual(["x".repeat(65535) + "é", '{"a":2}']);
  });

  test("a line is yielded while the file is still being written, so the file is never read whole", async () => {
    const dir = tempDir("spendwatch-robust-fifo-");
    const fifo = join(dir, "h.jsonl");
    const gate = join(dir, "gate");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    expect(spawnSync("mkfifo", [gate]).status).toBe(0);
    // The writer keeps the file open, writes one line, and waits for the test to release it before the second.
    const writer = Bun.spawn(["sh", "-c", 'exec 3> "$1"; printf \'%s\\n\' \'{"a":1}\' >&3; read _ < "$2"; printf \'%s\\n\' \'{"a":2}\' >&3; exec 3>&-', "sh", fifo, gate]);
    const lines = historyLines(fifo)[Symbol.asyncIterator]();
    expect((await lines.next()).value).toBe('{"a":1}');
    expect(spawnSync("sh", ["-c", 'echo go > "$1"', "sh", gate]).status).toBe(0);
    expect((await lines.next()).value).toBe('{"a":2}');
    expect((await lines.next()).done).toBe(true);
    expect(await writer.exited).toBe(0);
  });
});
