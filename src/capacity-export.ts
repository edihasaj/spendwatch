import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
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
  /** Override the ripgrep binary. An empty string forces "not found". */
  rgBin?: string;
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

function ripgrepBinary(override?: string): string | undefined {
  if (override !== undefined) return override || undefined;
  const fromPaths = ["/opt/homebrew/bin/rg", "/usr/local/bin/rg"].find(existsSync);
  if (fromPaths) return fromPaths;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "rg");
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

const usableZstdCache = new Map<string, boolean>();

function isUsableZstd(candidate: string): boolean {
  const cached = usableZstdCache.get(candidate);
  if (cached !== undefined) return cached;
  // A file can exist without being a runnable decoder (not executable, a
  // directory, a script that exits nonzero). A broken "zstd" makes ripgrep
  // drop every archive silently, so probe it instead of trusting existence.
  const result = spawnSync(candidate, ["--version"], { timeout: 3000, stdio: "ignore" });
  const usable = result.status === 0;
  usableZstdCache.set(candidate, usable);
  return usable;
}

function zstdBinary(): string | undefined {
  const override = process.env.SPENDWATCH_ZSTD_BIN?.trim();
  if (override && basename(override) === "zstd") {
    // Authoritative only for a `zstd` name: a missing or unusable override
    // means no decoder, rather than silently falling back to another copy.
    // Overrides with other names are ignored and the normal lookup runs.
    return existsSync(override) && isUsableZstd(override) ? override : undefined;
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "zstd");
    if (existsSync(candidate) && isUsableZstd(candidate)) return candidate;
  }
  return ["/opt/homebrew/bin/zstd", "/usr/local/bin/zstd"].find(
    (candidate) => existsSync(candidate) && isUsableZstd(candidate),
  );
}

type TreeScan = "found" | "none" | "unknown";

/** Walk a tree following symlinked directories. An unreadable directory
 *  means rollouts may exist, so it reports "unknown", never "none". */
function scanForRollouts(path: string, matches: (name: string) => boolean): TreeScan {
  try {
    if (!statSync(path).isDirectory()) return matches(basename(path)) ? "found" : "none";
  } catch {
    return "unknown";
  }
  const visited = new Set<string>();
  const walk = (dir: string): TreeScan => {
    let real: string;
    try {
      real = realpathSync(dir);
    } catch {
      return "unknown";
    }
    if (visited.has(real)) return "none";
    visited.add(real);
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return "unknown";
    }
    for (const entry of entries) {
      if (matches(entry.name)) return "found";
      const child = join(dir, entry.name);
      let isDirectory: boolean;
      try {
        isDirectory = statSync(child).isDirectory();
      } catch {
        return "unknown";
      }
      if (isDirectory) {
        const result = walk(child);
        if (result !== "none") return result;
      }
    }
    return "none";
  };
  return walk(path);
}

function mayHaveCompressedRollout(path: string): boolean {
  return scanForRollouts(path, (name) => name.endsWith(".jsonl.zst")) !== "none";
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
      if (lines[j].startsWith("rg: ")) break;
      const next = lines[j].trim();
      if (!next || /^[-=]+$/.test(next)) continue;
      // Decoder output repeats the path ("<path> : Read error (39) : ...",
      // or "zstd: <path>: ..."); keep only the reason after the path.
      const spaced = next.match(/^.+ : (.+)$/);
      const detail = next.match(/^(?:zstd|gzip|bzip2|xz|lz4|lzma|brotli): .+?: (.+)$/);
      reason = spaced ? spaced[1] : detail ? detail[1] : next;
      break;
    }
    skipped.push({ path: match[1], reason });
  }
  return skipped;
}

async function sessionEvents(path: string, rgOverride?: string): Promise<SessionEvent[]> {
  if (!existsSync(path)) return [];
  const rg = ripgrepBinary(rgOverride);
  if (!rg) {
    if (scanForRollouts(path, (name) => name.endsWith(".jsonl") || name.endsWith(".jsonl.zst")) !== "none") {
      throw new Error(`capacity-history-export: ripgrep (rg) not found, but rollout files exist under ${path}`);
    }
    return [];
  }
  const zstd = zstdBinary();
  // Stream-decode with rg --search-zip instead of the decoded cache in
  // src/codex-compressed-rollouts.ts: this export runs several times a day
  // over every archive, and a cache would keep all archives decoded on disk.
  // Walking the tree is only needed to tell "no decoder" from "nothing to decode".
  if (!zstd && mayHaveCompressedRollout(path)) {
    throw new Error(
      `capacity-history-export: cannot read compressed Codex rollouts under ${path}: no usable zstd decoder found (set SPENDWATCH_ZSTD_BIN to a zstd binary)`,
    );
  }
  const args = [
    rg,
    "--no-config",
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
  const stderr = await stderrText;
  const skipped = skippedFromStderr(stderr);
  // A partial scan must never look like a complete export: a signal kill or
  // an error exit with no per-file skip to explain it is a failure, not a
  // warning. Exit 2 with parsed skips, and exits 0/1, are normal.
  if (child.signalCode != null) {
    throw new Error(
      `capacity-history-export: ripgrep was killed by signal ${child.signalCode} while scanning ${path}: ${stderr.trim().slice(0, 500)}`,
    );
  }
  if (typeof child.exitCode === "number" && child.exitCode >= 2 && !skipped.length) {
    throw new Error(
      `capacity-history-export: ripgrep exited ${child.exitCode} while scanning ${path}: ${stderr.trim().slice(0, 500)}`,
    );
  }
  for (const entry of skipped) {
    process.stderr.write(`capacity-history-export: skipped or partly read ${entry.path}: ${entry.reason}\n`);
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
      for (const event of await sessionEvents(path, options.rgBin)) {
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
