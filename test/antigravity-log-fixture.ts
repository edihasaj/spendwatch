// Synthetic `agy` process logs for the account-timeline tests: the file name `agy` gives each process and the glog lines
// it writes. Times are on the local clock, as `agy` writes both its file names and its glog lines. Nothing here comes
// from a real log.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** A local-clock time on 8 December 2026 unless a day is given. */
export const localAt = (hour: number, minute: number, second = 0, day = 8): Date =>
  new Date(2026, 11, day, hour, minute, second);

/** The file name `agy` gives a process started at `started`: `acp-server-<stamp>-<pid>.log` or `cli-<stamp>.log`. */
export function logName(started: Date, kind: "acp-server" | "cli" = "acp-server", pid = 1000): string {
  const stamp = `${started.getFullYear()}${pad(started.getMonth() + 1)}${pad(started.getDate())}_` +
    `${pad(started.getHours())}${pad(started.getMinutes())}${pad(started.getSeconds())}`;
  return kind === "cli" ? `cli-${stamp}.log` : `acp-server-${stamp}-${pid}.log`;
}

/** One glog line at `when`, with glog's prefix: severity, month and day, time with microseconds. */
export function glog(when: Date, message: string, micros = 0): string {
  return `I${pad(when.getMonth() + 1)}${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}:` +
    `${pad(when.getSeconds())}.${pad(micros, 6)}      43 server.go:1] ${message}\n`;
}

/** The line `agy` writes when a process authenticates as `email`. */
export const signInLine = (when: Date, email: string): string =>
  glog(when, `server_oauth.go:226] OAuth: authenticated successfully as ${email}`);

/** Write a `log` directory with these files (name → whole content), creating the directory. */
export function writeLogs(logDir: string, files: Record<string, string>): void {
  mkdirSync(logDir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(logDir, name), text);
}
