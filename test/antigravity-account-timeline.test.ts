// The account each `agy` process was signed in as, read from its log. Synthetic logs only. These tests pin the rules:
// a process is signed in from its sign-in line to its last line; a swapped profile keeps each window's own account;
// parallel windows go to the log that names the conversation, else to the latest sign-in; malformed times are ignored;
// links, oversize logs and logs beyond the count cap are not read.
import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { accountAt, readAccountTimeline } from "../src/antigravity-account-timeline";
import { glog, localAt, logName, signInLine, writeLogs } from "./antigravity-log-fixture";
import { tempDir } from "./tmp";

const ALPHA = "alpha@example.com";
const BETA = "beta@example.com";
const CONVERSATION = "1bf0a716-7ccd-4327-b641-da5dd1880d91";

/** A fresh, not yet created `log` directory. */
const emptyLogDir = (): string => join(tempDir("antigravity-timeline-"), "log");
const ms = (when: Date): number => when.getTime();

describe("the account a call ran as, from process logs", () => {
  test("a process is signed in from its sign-in line to its last line", () => {
    const logDir = emptyLogDir();
    writeLogs(logDir, {
      [logName(localAt(9, 0))]: signInLine(localAt(9, 0), ALPHA) + glog(localAt(9, 30), "work") + glog(localAt(10, 0), "last"),
    });
    const timeline = readAccountTimeline(logDir);
    expect(accountAt(timeline, ms(localAt(8, 59)), CONVERSATION)).toBeUndefined();
    expect(accountAt(timeline, ms(localAt(9, 0)), CONVERSATION)).toBe(ALPHA);
    expect(accountAt(timeline, ms(localAt(10, 0)), CONVERSATION)).toBe(ALPHA); // the last line is inside
    expect(accountAt(timeline, ms(localAt(10, 0, 1)), CONVERSATION)).toBeUndefined();
  });

  test("a profile swapped A, then B, then A keeps each window's own account", () => {
    const logDir = emptyLogDir();
    writeLogs(logDir, {
      [logName(localAt(9, 0))]: signInLine(localAt(9, 0), ALPHA) + glog(localAt(10, 0), "last"),
      [logName(localAt(11, 0), "acp-server", 2)]: signInLine(localAt(11, 0), BETA) + glog(localAt(12, 0), "last"),
      [logName(localAt(13, 0), "acp-server", 3)]: signInLine(localAt(13, 0), ALPHA) + glog(localAt(14, 0), "last"),
    });
    const timeline = readAccountTimeline(logDir);
    expect(timeline.skipped).toBe(0);
    expect(timeline.signIns.map((sign) => sign.account)).toEqual([ALPHA, BETA, ALPHA]);
    expect(accountAt(timeline, ms(localAt(9, 30)), CONVERSATION)).toBe(ALPHA);
    expect(accountAt(timeline, ms(localAt(11, 30)), CONVERSATION)).toBe(BETA);
    expect(accountAt(timeline, ms(localAt(13, 30)), CONVERSATION)).toBe(ALPHA);
  });

  test("a process that signs in again mid-run splits its own log into windows", () => {
    const logDir = emptyLogDir();
    writeLogs(logDir, {
      [logName(localAt(9, 0))]: signInLine(localAt(9, 0), ALPHA) + signInLine(localAt(11, 0), BETA) + glog(localAt(12, 0), "last"),
    });
    const timeline = readAccountTimeline(logDir);
    expect(accountAt(timeline, ms(localAt(10, 0)), CONVERSATION)).toBe(ALPHA);
    expect(accountAt(timeline, ms(localAt(11, 30)), CONVERSATION)).toBe(BETA);
  });

  test("two sign-ins in the same millisecond leave the later one in charge of that instant", () => {
    const logDir = emptyLogDir();
    writeLogs(logDir, {
      [logName(localAt(9, 0))]: signInLine(localAt(9, 0), ALPHA) + signInLine(localAt(9, 0), ALPHA) + glog(localAt(10, 0), "last"),
    });
    expect(accountAt(readAccountTimeline(logDir), ms(localAt(9, 30)), CONVERSATION)).toBe(ALPHA);
  });

  test("a log with no sign-in names no account, and a missing or empty directory names none", () => {
    const logDir = emptyLogDir();
    writeLogs(logDir, { [logName(localAt(9, 0))]: glog(localAt(9, 0), "no sign-in here") });
    expect(readAccountTimeline(logDir)).toMatchObject({ signIns: [], windows: [] });
    expect(readAccountTimeline(emptyLogDir())).toMatchObject({ signIns: [], windows: [], skipped: 0 });
    expect(accountAt(readAccountTimeline(logDir), ms(localAt(9, 30)), CONVERSATION)).toBeUndefined();
  });

  test("a call with no time is not placed", () => {
    const logDir = emptyLogDir();
    writeLogs(logDir, { [logName(localAt(9, 0))]: signInLine(localAt(9, 0), ALPHA) + glog(localAt(10, 0), "last") });
    const timeline = readAccountTimeline(logDir);
    expect(accountAt(timeline, 0, CONVERSATION)).toBeUndefined();
    expect(accountAt(timeline, Number.NaN, CONVERSATION)).toBeUndefined();
  });

  test("the conversation a log names decides a parallel call, whatever the case of its id", () => {
    const logDir = emptyLogDir();
    writeLogs(logDir, {
      [logName(localAt(9, 0), "acp-server", 1)]: signInLine(localAt(9, 0), ALPHA) +
        glog(localAt(10, 20), `Advertising 64 slash commands for session ${CONVERSATION.toUpperCase()}`) + glog(localAt(12, 0), "last"),
      [logName(localAt(10, 30), "acp-server", 2)]: signInLine(localAt(10, 30), BETA) + glog(localAt(11, 0), "last"),
    });
    const timeline = readAccountTimeline(logDir);
    // Both windows cover 10:45. The named one is ALPHA's, though BETA signed in more recently.
    expect(accountAt(timeline, ms(localAt(10, 45)), CONVERSATION)).toBe(ALPHA);
    expect(accountAt(timeline, ms(localAt(10, 45)), "ffffffff-ffff-4fff-8fff-ffffffffffff")).toBe(BETA);
  });

  test("a log name whose date is not a date is counted as skipped, and other files are not logs", () => {
    const logDir = emptyLogDir();
    writeLogs(logDir, {
      "acp-server-20261340_090000-1.log": signInLine(localAt(9, 0), ALPHA),
      "acp-login-20261208_090000-1.log": signInLine(localAt(9, 0), BETA),
      "notes.txt": signInLine(localAt(9, 0), BETA),
    });
    const timeline = readAccountTimeline(logDir);
    expect(timeline.windows).toEqual([]);
    expect(timeline.skipped).toBe(1);
  });

  test("a sign-in or line whose time is malformed contributes nothing and does not extend a window", () => {
    const logDir = emptyLogDir();
    writeLogs(logDir, {
      [logName(localAt(9, 0))]:
        // Month 13 and hour 25 are not times; a five-digit fraction is not glog's prefix. None of them is a sign-in or a last line.
        "I1399 08:00:00.000000      43 server_oauth.go:226] OAuth: authenticated successfully as " + BETA + "\n" +
        signInLine(localAt(9, 0), ALPHA) +
        glog(localAt(10, 0), "last") +
        "I1208 25:61:00.000000      43 server.go:1] noise after the real last line\n" +
        "I1208 11:00:00.00000      43 server.go:1] short fraction\n",
    });
    const timeline = readAccountTimeline(logDir);
    expect(timeline.signIns).toEqual([{ at: ms(localAt(9, 0)), account: ALPHA }]);
    expect(accountAt(timeline, ms(localAt(8, 30)), CONVERSATION)).toBeUndefined();
    expect(accountAt(timeline, ms(localAt(9, 30)), CONVERSATION)).toBe(ALPHA);
    expect(accountAt(timeline, ms(localAt(10, 30)), CONVERSATION)).toBeUndefined();
  });

  test("a glog year is the one nearest the log's own start, across New Year", () => {
    const logDir = emptyLogDir();
    writeLogs(logDir, {
      [logName(localAt(23, 59, 0, 31))]: signInLine(localAt(23, 59, 30, 31), ALPHA) + signInLine(new Date(2027, 0, 1, 0, 0, 10), BETA) + glog(new Date(2027, 0, 1, 0, 5), "last"),
    });
    const timeline = readAccountTimeline(logDir);
    expect(timeline.signIns.map((sign) => sign.account)).toEqual([ALPHA, BETA]);
    expect(accountAt(timeline, ms(new Date(2027, 0, 1, 0, 0, 30)), CONVERSATION)).toBe(BETA);
  });

  test("a log that is a link is refused, and so is a log directory that is one", () => {
    const real = tempDir("antigravity-timeline-real-");
    const realLog = join(real, "real.log");
    writeLogs(real, { "real.log": signInLine(localAt(9, 0), ALPHA) + glog(localAt(10, 0), "last") });

    const logDir = emptyLogDir();
    mkdirSync(logDir, { recursive: true });
    symlinkSync(realLog, join(logDir, logName(localAt(9, 0))));
    const linked = readAccountTimeline(logDir);
    expect(linked.windows).toEqual([]);
    expect(linked.skipped).toBe(1);

    const directoryLink = join(tempDir("antigravity-timeline-link-"), "log");
    symlinkSync(real, directoryLink);
    expect(readAccountTimeline(directoryLink)).toMatchObject({ windows: [], signIns: [], skipped: 0 });
  });

  test("a log over the byte cap is skipped whole, not read in part", () => {
    const logDir = emptyLogDir();
    writeLogs(logDir, { [logName(localAt(9, 0))]: signInLine(localAt(9, 0), ALPHA) + glog(localAt(10, 0), "last") });
    const capped = readAccountTimeline(logDir, { maxLogBytes: 40 });
    expect(capped.windows).toEqual([]);
    expect(capped.skipped).toBe(1);
    expect(readAccountTimeline(logDir).windows).toHaveLength(1);
  });

  test("only the newest logs up to the count cap are read", () => {
    const logDir = emptyLogDir();
    writeLogs(logDir, {
      [logName(localAt(8, 0))]: signInLine(localAt(8, 0), ALPHA) + glog(localAt(9, 0), "last"),
      [logName(localAt(10, 0), "acp-server", 2)]: signInLine(localAt(10, 0), BETA) + glog(localAt(11, 0), "last"),
    });
    const capped = readAccountTimeline(logDir, { maxLogs: 1 });
    expect(capped.skipped).toBe(1);
    expect(accountAt(capped, ms(localAt(8, 30)), CONVERSATION)).toBeUndefined();
    expect(accountAt(capped, ms(localAt(10, 30)), CONVERSATION)).toBe(BETA);
  });
});
