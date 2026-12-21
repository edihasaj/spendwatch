import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { defaultCodexRoots } from "./sources";

const UNKNOWN_CODEX_ACCOUNT = "Unknown Codex account";

interface ExportWindow {
  kind: "session" | "weekly";
  usedPercent: number;
  resetsAt?: string;
  windowMinutes: number;
}

interface ExportRecord {
  provider: "codex";
  account: string;
  device: string;
  source: string;
  sampledAt: string;
  plan: string;
  windows: ExportWindow[];
}

interface SessionEvent {
  sampledAt: string;
  plan: string;
  windows: ExportWindow[];
}

export interface CapacityExportRoot {
  path: string;
  /** Explicit operator configuration, never inferred from the current auth file. */
  account?: string;
}

export interface CapacityExportOptions {
  roots?: CapacityExportRoot[];
  write?: (text: string) => void;
}

function accountForRoot(root: CapacityExportRoot): string {
  if (root.account?.trim()) return root.account;
  const home = basename(dirname(root.path));
  if (home === ".codex") return UNKNOWN_CODEX_ACCOUNT;
  if (home.startsWith(".codex-")) return `Codex profile: ${home.slice(".codex-".length)} (unverified)`;
  return UNKNOWN_CODEX_ACCOUNT;
}

function isoFromEpoch(value: unknown): string | undefined {
  const seconds = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return new Date(seconds * 1000).toISOString();
}

function eventWindows(rateLimits: any): ExportWindow[] {
  const values = [rateLimits?.primary, rateLimits?.secondary, rateLimits?.tertiary];
  const windows: ExportWindow[] = [];
  for (const value of values) {
    const usedPercent = Number(value?.used_percent);
    const windowMinutes = Number(value?.window_minutes);
    if (!Number.isFinite(usedPercent) || !Number.isFinite(windowMinutes) || windowMinutes <= 0) continue;
    windows.push({
      kind: windowMinutes >= 7 * 24 * 60 ? "weekly" : "session",
      usedPercent: Math.min(100, Math.max(0, usedPercent)),
      resetsAt: isoFromEpoch(value?.resets_at),
      windowMinutes,
    });
  }
  return windows;
}

function ripgrepBinary(): string | undefined {
  return ["/opt/homebrew/bin/rg", "/usr/local/bin/rg"].find(existsSync);
}

function zstdBinary(): string | undefined {
  const override = process.env.SPENDWATCH_ZSTD_BIN?.trim();
  if (override && basename(override) === "zstd") {
    // An explicit zstd override is authoritative: a missing one means no
    // usable decoder, rather than silently falling back to another copy.
    return existsSync(override) ? override : undefined;
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "zstd");
    if (existsSync(candidate)) return candidate;
  }
  return ["/opt/homebrew/bin/zstd", "/usr/local/bin/zstd"].find(existsSync);
}

function hasCompressedRollout(path: string): boolean {
  try {
    if (path.endsWith(".jsonl.zst")) return true;
    if (!statSync(path).isDirectory()) return false;
    const walk = (dir: string): boolean => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return false;
      }
      for (const entry of entries) {
        if (entry.name.endsWith(".jsonl.zst")) return true;
        if (entry.isDirectory() && walk(join(dir, entry.name))) return true;
      }
      return false;
    };
    return walk(path);
  } catch {
    return false;
  }
}

function parseEventLine(line: string, events: SessionEvent[]): void {
  if (!line) return;
  try {
    const parsed = JSON.parse(line);
    const sampledAt = parsed?.timestamp;
    const rateLimits = parsed?.payload?.rate_limits;
    if (typeof sampledAt !== "string" || !rateLimits || rateLimits.limit_id !== "codex") return;
    const windows = eventWindows(rateLimits);
    if (!Number.isFinite(Date.parse(sampledAt)) || !windows.length) return;
    events.push({
      sampledAt,
      plan: typeof rateLimits.plan_type === "string" ? rateLimits.plan_type : "unknown",
      windows,
    });
  } catch {}
}

function skippedFromStderr(text: string): Array<{ path: string; reason: string }> {
  const skipped: Array<{ path: string; reason: string }> = [];
  const seen = new Set<string>();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    // rg reports a file it cannot read on one line ("rg: <path>: Permission denied"),
    // and a failed decompression as a header line followed by the decoder's output.
    const single = lines[i].match(/^rg: (\/.+?): (\S.*)$/);
    if (single) {
      if (!seen.has(single[1])) {
        seen.add(single[1]);
        skipped.push({ path: single[1], reason: single[2] });
      }
      continue;
    }
    const match = lines[i].match(/^rg: (.+?):\s*$/);
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    let reason = "unreadable archive";
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j].trim();
      if (!next || /^[-=]+$/.test(next)) continue;
      const detail = next.match(/^(?:zstd|gzip|bzip2|xz|lz4|lzma|brotli): .+?: (.+)$/);
      reason = detail ? detail[1] : next;
      break;
    }
    skipped.push({ path: match[1], reason });
  }
  return skipped;
}

async function sessionEvents(path: string): Promise<SessionEvent[]> {
  const rg = ripgrepBinary();
  if (!rg || !existsSync(path)) return [];
  const zstd = zstdBinary();
  // Stream-decode with rg --search-zip instead of the decoded cache in
  // src/codex-compressed-rollouts.ts: this export runs several times a day
  // over every archive, and a cache would keep all archives decoded on disk.
  // Walking the tree is only needed to tell "no decoder" from "nothing to decode".
  if (!zstd && hasCompressedRollout(path)) {
    throw new Error(
      `capacity-history-export: cannot read compressed Codex rollouts under ${path}: no usable zstd decoder found (set SPENDWATCH_ZSTD_BIN to a zstd binary)`,
    );
  }
  const args = [
    rg,
    "--no-heading",
    "--no-filename",
    "--fixed-strings",
    ...(zstd ? ["--search-zip"] : []),
    "--glob",
    "*.jsonl",
    ...(zstd ? ["--glob", "*.jsonl.zst"] : []),
    '"rate_limits"',
    path,
  ];
  const child = Bun.spawn(args, {
    stdout: "pipe",
    stderr: "pipe",
    ...(zstd
      ? { env: { ...process.env, PATH: [dirname(zstd), process.env.PATH].filter(Boolean).join(delimiter) } }
      : {}),
  });
  const stderrText = new Response(child.stderr).text();
  const events: SessionEvent[] = [];
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of child.stdout) {
    pending += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      parseEventLine(pending.slice(0, newline), events);
      pending = pending.slice(newline + 1);
    }
  }
  pending += decoder.decode();
  if (pending) parseEventLine(pending, events);
  await child.exited;
  const skipped = skippedFromStderr(await stderrText);
  for (const entry of skipped) {
    process.stderr.write(`capacity-history-export: skipped ${entry.path}: ${entry.reason}\n`);
  }
  if (skipped.length) {
    process.stderr.write(`capacity-history-export: skipped ${skipped.length} unreadable file${skipped.length === 1 ? "" : "s"}\n`);
  }
  return events;
}

function writeRecords(records: ExportRecord[], write: (text: string) => void): void {
  const chunkSize = 2000;
  for (let index = 0; index < records.length; index += chunkSize) {
    const text = records.slice(index, index + chunkSize).map((record) => JSON.stringify(record)).join("\n") + "\n";
    write(text);
  }
}

export async function exportCapacityHistory(device: string, options: CapacityExportOptions = {}): Promise<{ records: number; firstAt?: string; lastAt?: string }> {
  const records: ExportRecord[] = [];
  const eventPaths = new Set<string>();
  const roots = options.roots ?? defaultCodexRoots();

  for (const root of roots) {
    const account = accountForRoot(root);
    // `defaultCodexRoots` already includes archived-only homes. Add a sibling
    // archive for live roots, but scan each physical path exactly once.
    for (const path of [root.path, join(dirname(root.path), "archived_sessions")]) {
      if (!existsSync(path)) continue;
      let canonical: string;
      try {
        canonical = realpathSync(path);
      } catch {
        continue;
      }
      if (eventPaths.has(canonical)) continue;
      eventPaths.add(canonical);
      for (const event of await sessionEvents(path)) {
        records.push({
          provider: "codex",
          account,
          device,
          source: "codex-session-log",
          sampledAt: event.sampledAt,
          plan: event.plan,
          windows: event.windows,
        });
      }
    }
  }

  records.sort((a, b) => Date.parse(a.sampledAt) - Date.parse(b.sampledAt));
  writeRecords(records, options.write ?? ((text) => process.stdout.write(text)));
  return {
    records: records.length,
    firstAt: records[0]?.sampledAt,
    lastAt: records.at(-1)?.sampledAt,
  };
}
