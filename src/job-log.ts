// Timestamped, reason-bearing log lines for background jobs (quota polling and
// report uploads). Every line starts with an ISO 8601 time.
//
// Two shapes exist on purpose:
// - `quotaFailureLine` keeps the wording that already existed, `<provider>
//   capacity <reason> for <account>: <message>`. `manager`'s export script
//   greps that text (`claude capacity unauthenticated`), so only a time is added.
// - `jobFailureLine` is for lines that are new: it names what was tried (provider,
//   account label as the UI shows it, step) and the real reason.
//
// Callers pass only labels already shown in the UI and messages already safe to
// print. `scrubText` strips credential shapes (Bearer tokens, cookies, secrets).
// Request headers and response bodies must never be passed in.

export interface JobFailure {
  provider: string;
  /** Account label as already shown in the UI, when known. */
  account?: string;
  /** What was attempted, e.g. "record capacity history", "read rollout file". */
  step: string;
  error?: unknown;
  status?: number;
  message?: string;
  now?: () => number;
}

export function scrubText(text: string): string {
  return text
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(set-cookie|cookie|authorization|api[_-]?key|token|secret)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/\b(?:sk-|gh[opsu]_|xox[baprs]-)[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
}

/** The one reason a failure line states: an HTTP status, a timeout, or the first line of the error text. */
export function safeReason(error?: unknown, status?: number, message?: string): string {
  if (typeof status === "number" && Number.isFinite(status)) return `HTTP ${status}`;
  const raw = message ?? (error instanceof Error ? error.message : typeof error === "string" ? error : undefined);
  if (!raw) return "unknown error";
  const text = scrubText(raw.split("\n")[0] ?? raw);
  if (/timed?\s*out|timeout|AbortError|deadline/i.test(text)) return "timeout";
  const http = /\bHTTP\s*(\d{3})\b|\bstatus(?:\s*code)?\s*[:=]?\s*(\d{3})\b/i.exec(text);
  if (http) return `HTTP ${http[1] ?? http[2]}`;
  return text.slice(0, 200) || "unknown error";
}

const isoNow = (now: () => number = Date.now): string => new Date(now()).toISOString();

export function jobFailureLine(failure: JobFailure): string {
  const who = failure.account ? ` account=${scrubText(failure.account)}` : "";
  return `${isoNow(failure.now)} ${failure.provider} ${failure.step} failed${who}: ${safeReason(failure.error, failure.status, failure.message)}`;
}

/** A line the caller has already worded, prefixed with its ISO 8601 time. */
export function stampLine(line: string, now: () => number = Date.now): string {
  return `${isoNow(now)} ${line}`;
}

/**
 * A quota read that failed, worded as it always was and prefixed with its time. The message is
 * scrubbed but not cut short, so the text a reader matches stays whole.
 */
export function quotaFailureLine(
  provider: string,
  failure: { reason: string; email?: string; message: string; status?: number },
  now: () => number = Date.now,
): string {
  const who = failure.email ? ` for ${failure.email}` : "";
  const http = typeof failure.status === "number" ? ` (HTTP ${failure.status})` : "";
  return `${isoNow(now)} ${provider} capacity ${failure.reason}${who}: ${scrubText(failure.message)}${http}`;
}

/** Summary line for an export that skipped rollouts; the count is the number of distinct files. */
export function skippedRolloutsLine(count: number, now: () => number = Date.now): string {
  return `${isoNow(now)} codex export: skipped ${count} unreadable or malformed rollout file(s); the rest was exported`;
}
