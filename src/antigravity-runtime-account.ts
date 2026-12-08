// The Google account T3's running Antigravity sessions authenticate as, read from the newest `acp-server` log.
//
// The profile file can name the pinned account while the agy processes T3 started authenticate as another one: agy reads
// the shared login-keychain item before the profile's own file, so a session started now signs in as whoever the keychain
// holds. agy records each sign-in in `<profile home>/log/acp-server-*.log` with the fixed line
// `OAuth: authenticated successfully as <address>`. This module reads only that line, only from the newest log modified
// within the window. Nothing else in a log is read into memory beyond the bounded tail, and nothing from it is printed.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { isAccountEmail } from "./gemini-credential";

/** A log older than this names a session that is no longer running, so it is not a signal. */
export const RUNTIME_LOG_WINDOW_MS = 6 * 60 * 60_000;
/** Only the end of a log is read: agy appends, and the newest sign-in is the last line of its kind. */
const TAIL_BYTES = 256 * 1024;
const LOG_NAME = /^acp-server-[A-Za-z0-9._-]{1,120}\.log$/;
const AUTHENTICATED = /OAuth: authenticated successfully as ([^\s"'<>]{1,320})/gu;

/**
 * The account the newest recent `acp-server` log authenticated as, or undefined when there is no such log, the log is
 * older than the window, the directory or file is a link, or the log names no account. Never throws.
 */
export function runtimeSignInAccount(profileHome: string, nowMs = Date.now()): string | undefined {
  try {
    const newest = newestServerLog(join(profileHome, "log"), nowMs);
    if (!newest) return undefined;
    let found: string | undefined;
    for (const match of readTail(newest).matchAll(AUTHENTICATED)) found = match[1];
    return found && isAccountEmail(found) ? found : undefined;
  } catch {
    return undefined;
  }
}

interface ServerLog {
  path: string;
  size: number;
}

function newestServerLog(directory: string, nowMs: number): ServerLog | undefined {
  const info = lstatSync(directory, { throwIfNoEntry: false });
  if (!info || !info.isDirectory() || info.isSymbolicLink()) return undefined;
  let newest: (ServerLog & { mtimeMs: number }) | undefined;
  for (const name of readdirSync(directory)) {
    if (!LOG_NAME.test(name)) continue;
    const path = join(directory, name);
    const file = lstatSync(path);
    if (!file.isFile() || file.isSymbolicLink()) continue;
    if (!newest || file.mtimeMs > newest.mtimeMs) newest = { path, size: file.size, mtimeMs: file.mtimeMs };
  }
  if (!newest || nowMs - newest.mtimeMs > RUNTIME_LOG_WINDOW_MS) return undefined;
  return { path: newest.path, size: newest.size };
}

/** The last `TAIL_BYTES` of a log, opened without following a link. Returns "" for anything that is not a regular file. */
function readTail(log: ServerLog): string {
  const descriptor = openSync(log.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile()) return "";
    const start = Math.max(0, info.size - TAIL_BYTES);
    const buffer = Buffer.alloc(info.size - start);
    let filled = 0;
    while (filled < buffer.length) {
      const read = readSync(descriptor, buffer, filled, buffer.length - filled, start + filled);
      if (read === 0) break;
      filled += read;
    }
    return buffer.subarray(0, filled).toString("utf8");
  } finally {
    closeSync(descriptor);
  }
}
