// Which Google account each `agy` process was signed in as, and for how long, read from the process's own log.
//
// A conversation store names no account. Each `agy` process (a T3 `acp-server`, or a direct run's `cli-*.log`)
// writes `OAuth: authenticated successfully as <address>` whenever it signs in, and every glog line carries a
// timestamp. A process is signed in as that account from the line until its next sign-in, or until its last line.
// A call is credited to the account whose window holds the call's time, so a profile swapped to another account
// keeps each call under the account that was live when it ran.
//
// Only sign-in addresses, timestamps and conversation ids leave this parser. Logs are capped in count and in bytes,
// read without following links, and never printed.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { isAccountEmail } from "./gemini-credential";

export const TIMELINE_MAX_LOGS = 400;
export const TIMELINE_MAX_LOG_BYTES = 8 * 1024 * 1024;

/** `acp-server-20261208_213144-63019.log` (T3) and `cli-20261208_065635.log` (direct run); the name carries the start. */
const LOG_NAME = /^(?:acp-server|cli)-(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})(?:-\d{1,9})?\.log$/;
/** A glog line's prefix: severity, month, day, time with microseconds. The year is not in the line. */
const GLOG_TIME = /^[IWEF](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{6})\s/;
const SIGN_IN = /OAuth: authenticated successfully as ([^\s"'<>]{1,320})/;
const CONVERSATION_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** Lines naming conversations kept per log; a log that names more than this loses the rest of its ids, not its sign-ins. */
const MAX_ID_LINES = 4096;

export interface AccountTimelineOptions {
  /** The newest logs read per directory. */
  maxLogs?: number;
  /** Logs larger than this are skipped whole: a partial log could hide its last line or a sign-in. */
  maxLogBytes?: number;
}

export interface AccountWindow {
  account: string;
  /** Inclusive start, epoch milliseconds. */
  start: number;
  /** Exclusive end, epoch milliseconds. */
  end: number;
  /** Lower-case conversation ids the log named while this window was open. */
  conversations: Set<string>;
}

export interface AccountTimeline {
  /** Every sign-in across the directory's logs, oldest first. */
  signIns: Array<{ at: number; account: string }>;
  windows: AccountWindow[];
  /** Logs not read: over the count cap, links, too large, or a name whose date is not a date. */
  skipped: number;
}

interface ParsedLog {
  start: number;
  /** The latest timestamped line in the log. */
  last: number;
  signIns: Array<{ at: number; account: string }>;
  named: Array<{ at: number; ids: string[] }>;
}

/**
 * Read the timeline of one `log` directory. Never throws: a directory that is a link or cannot be listed has no
 * timeline, and a log that cannot be read is counted in `skipped` and contributes nothing.
 */
export function readAccountTimeline(directory: string, options: AccountTimelineOptions = {}): AccountTimeline {
  const timeline: AccountTimeline = { signIns: [], windows: [], skipped: 0 };
  const maxLogs = options.maxLogs ?? TIMELINE_MAX_LOGS;
  const maxLogBytes = options.maxLogBytes ?? TIMELINE_MAX_LOG_BYTES;
  let names: string[];
  try {
    const info = lstatSync(directory, { throwIfNoEntry: false });
    if (!info?.isDirectory() || info.isSymbolicLink()) return timeline;
    names = readdirSync(directory);
  } catch {
    return timeline;
  }
  const logs: Array<{ path: string; start: number }> = [];
  for (const name of names) {
    const match = LOG_NAME.exec(name);
    if (!match) continue;
    const fields = match.slice(1, 7).map(Number) as [number, number, number, number, number, number];
    const start = localMs(fields, 0);
    if (start === undefined) {
      timeline.skipped++;
      continue;
    }
    logs.push({ path: join(directory, name), start });
  }
  logs.sort((a, b) => b.start - a.start);
  timeline.skipped += Math.max(0, logs.length - maxLogs);
  for (const log of logs.slice(0, maxLogs)) {
    const parsed = readLog(log.path, log.start, maxLogBytes);
    if (parsed) addLog(timeline, parsed);
    else timeline.skipped++;
  }
  timeline.signIns.sort((a, b) => a.at - b.at);
  return timeline;
}

/**
 * The account a call at `at` (epoch ms) ran as, or undefined when no log covers that time. A call under several
 * windows of different accounts (parallel processes on one profile) goes to the window whose log names the conversation;
 * failing that, to the latest sign-in before the call.
 */
export function accountAt(timeline: AccountTimeline, at: number, conversation: string): string | undefined {
  if (!(at > 0)) return undefined;
  const covering = timeline.windows.filter((window) => at >= window.start && at < window.end);
  if (!covering.length) return undefined;
  const single = agreedAccount(covering);
  if (single) return single;
  const id = conversation.toLowerCase();
  const named = agreedAccount(covering.filter((window) => window.conversations.has(id)));
  if (named) return named;
  let nearest: string | undefined;
  for (const sign of timeline.signIns) {
    if (sign.at > at) break;
    nearest = sign.account;
  }
  return nearest;
}

function agreedAccount(windows: AccountWindow[]): string | undefined {
  const accounts = new Set(windows.map((window) => window.account));
  return accounts.size === 1 ? [...accounts][0] : undefined;
}

function addLog(timeline: AccountTimeline, log: ParsedLog): void {
  const signIns = [...log.signIns].sort((a, b) => a.at - b.at);
  timeline.signIns.push(...signIns);
  for (let i = 0; i < signIns.length; i++) {
    const sign = signIns[i]!;
    const next = signIns[i + 1];
    const start = sign.at;
    // The last window runs one millisecond past the last line, so that line is inside it.
    const end = next ? next.at : Math.max(log.last, start) + 1;
    if (end <= start) continue; // two sign-ins in the same millisecond: the later one owns the instant
    const conversations = new Set<string>();
    for (const line of log.named) {
      if (line.at < start || line.at >= end) continue;
      for (const id of line.ids) conversations.add(id.toLowerCase());
    }
    timeline.windows.push({ account: sign.account, start, end, conversations });
  }
}

function readLog(path: string, start: number, maxBytes: number): ParsedLog | undefined {
  let text: string | undefined;
  try {
    text = readWhole(path, maxBytes);
  } catch {
    return undefined; // a link (O_NOFOLLOW refuses it), a directory, or a file that vanished
  }
  if (text === undefined) return undefined;
  const anchor = { year: new Date(start).getFullYear(), ms: start };
  const parsed: ParsedLog = { start, last: start, signIns: [], named: [] };
  let idLines = 0;
  for (const line of text.split("\n")) {
    const at = glogTime(line, anchor);
    if (at === undefined) continue; // no glog prefix, or a time that is not a time
    parsed.last = Math.max(parsed.last, at);
    const sign = SIGN_IN.exec(line);
    if (sign && isAccountEmail(sign[1]!)) parsed.signIns.push({ at, account: sign[1]! });
    if (idLines < MAX_ID_LINES) {
      const ids = line.match(CONVERSATION_ID);
      if (ids) {
        idLines++;
        parsed.named.push({ at, ids });
      }
    }
  }
  return parsed;
}

/** The whole file, opened without following a link, and only if it is a regular file within the cap. */
function readWhole(path: string, maxBytes: number): string | undefined {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size > maxBytes) return undefined;
    const buffer = Buffer.alloc(info.size);
    let filled = 0;
    while (filled < buffer.length) {
      const read = readSync(descriptor, buffer, filled, buffer.length - filled, filled);
      if (read === 0) break;
      filled += read;
    }
    return buffer.subarray(0, filled).toString("utf8");
  } finally {
    closeSync(descriptor);
  }
}

/**
 * A glog time as epoch ms. The line gives no year, so the year is whichever of the three around the log's own start
 * puts the line nearest it (a log that starts on 31 December and logs on 1 January stays in the right year).
 */
function glogTime(line: string, anchor: { year: number; ms: number }): number | undefined {
  const match = GLOG_TIME.exec(line);
  if (!match) return undefined;
  const [month, day, hour, minute, second] = match.slice(1, 6).map(Number) as [number, number, number, number, number];
  const micros = Number(match[6]);
  let best: number | undefined;
  for (const year of [anchor.year - 1, anchor.year, anchor.year + 1]) {
    const ms = localMs([year, month, day, hour, minute, second], micros);
    if (ms !== undefined && (best === undefined || Math.abs(ms - anchor.ms) < Math.abs(best - anchor.ms))) best = ms;
  }
  return best;
}

/**
 * Local-time epoch ms, the clock `agy` writes its file names and glog lines in. Out-of-range fields and dates that do
 * not exist (30 February) are undefined rather than rolled over.
 */
function localMs(
  [year, month, day, hour, minute, second]: [number, number, number, number, number, number],
  micros: number,
): number | undefined {
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59 || micros > 999_999) {
    return undefined;
  }
  const at = new Date(year, month - 1, day, hour, minute, second, Math.floor(micros / 1000));
  if (at.getFullYear() !== year || at.getMonth() !== month - 1 || at.getDate() !== day) return undefined;
  const ms = at.getTime();
  return Number.isFinite(ms) ? ms : undefined;
}
