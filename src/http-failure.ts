/**
 * The dashboard server's HTTP report site for failed requests.
 *
 * Every request that threw used to send one `spendwatch.http.failure` event tagged only with
 * its method, and answer 500. A managed connection that died between requests therefore
 * produced a report and a 500 for the first read after it, although the store reopens on
 * the next call (SPENDWATCH-4: 15 GET events tagged only `ManagedDatabaseError`). The events
 * could not say which route failed or whether it was a lost socket or a real SQL error.
 *
 * Here an idempotent read retries once on a fresh connection after the socket died, and a
 * failure is classified with the capacity monitor's closed vocabulary. A temporary database
 * state answers 503 with `Retry-After` and reports once per route and category per outage,
 * with a reminder while it lasts. Anything else still answers 500 and reports every time,
 * now with the route, category and exact SQLSTATE. Raw error text never leaves this module.
 */
import { classifyMonitorError, MONITOR_REMINDER_MS, type MonitorFailureCategory } from "./monitor-failure-policy";

/** Closed vocabulary of dashboard routes; nothing from the request path is reported. */
export type HttpRoute =
  | "managed-health"
  | "managed-watermark"
  | "capacity-poll"
  | "push"
  | "page"
  | "static";

export function httpRoute(pathname: string): HttpRoute {
  if (pathname === "/api/managed-health") return "managed-health";
  if (pathname === "/api/managed-watermark") return "managed-watermark";
  if (pathname.startsWith("/api/capacity/poll/")) return "capacity-poll";
  if (pathname.startsWith("/api/push/")) return "push";
  if (pathname === "/" || pathname === "/index.html") return "page";
  return "static";
}

/** Expected states of the managed archive: the request may simply be retried later. */
const TEMPORARY_CATEGORIES = new Set<MonitorFailureCategory>([
  "managed-transport",
  "managed-timeout",
  "managed-lock-contention",
  "managed-writer-deferred",
  "sqlite-busy",
]);

/** Seconds a client should wait before retrying a request that met a temporary state. */
export const HTTP_RETRY_AFTER_SECONDS = 5;

/**
 * Runs an idempotent read, and once more if the connection it used had died. The store
 * holders discard a dead connection before rethrowing, so the second call opens a fresh
 * one. Only a lost socket is retried: a timeout may mean load, and a SQL error is a defect.
 * Never use this for a write; a failed write statement is still never replayed.
 */
export function readWithReconnect<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (classifyMonitorError(error).category !== "managed-transport") throw error;
    return read();
  }
}

export interface HttpFailureDecision {
  route: HttpRoute;
  category: MonitorFailureCategory;
  code?: string;
  temporary: boolean;
  status: 500 | 503;
  /** Send one telemetry event for this failure. */
  report: boolean;
  /** This report is the periodic reminder for an outage already reported. */
  reminder: boolean;
}

interface Episode {
  reportedAtMs: number;
}

/**
 * Per route and category: the first temporary failure of an outage reports, repeats stay
 * quiet, and a still-failing outage reports again once per `reminderMs`. A successful
 * request on the route ends its outages. Bounded by the closed vocabularies above.
 */
export class HttpFailurePolicy {
  private readonly now: () => number;
  private readonly reminderMs: number;
  private readonly episodes = new Map<string, Episode>();

  constructor(options: { now?: () => number; reminderMs?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.reminderMs = options.reminderMs ?? MONITOR_REMINDER_MS;
  }

  note(route: HttpRoute, error: unknown): HttpFailureDecision {
    const classified = classifyMonitorError(error);
    const temporary = TEMPORARY_CATEGORIES.has(classified.category);
    const base = {
      route,
      category: classified.category,
      ...(classified.code ? { code: classified.code } : {}),
      temporary,
    };
    if (!temporary) return { ...base, status: 500, report: true, reminder: false };
    const key = `${route}:${classified.category}`;
    const now = this.now();
    const episode = this.episodes.get(key);
    if (!episode) {
      this.episodes.set(key, { reportedAtMs: now });
      return { ...base, status: 503, report: true, reminder: false };
    }
    const reminder = now - episode.reportedAtMs >= this.reminderMs;
    if (reminder) episode.reportedAtMs = now;
    return { ...base, status: 503, report: reminder, reminder };
  }

  succeeded(route: HttpRoute): void {
    for (const key of this.episodes.keys()) {
      if (key.startsWith(`${route}:`)) this.episodes.delete(key);
    }
  }
}

/** The bounded telemetry tags for a decision; `telemetry.ts` drops anything else. */
export function httpFailureTags(decision: HttpFailureDecision, method: string): Record<string, string> {
  return {
    component: "http",
    method: method.toLowerCase(),
    operation: `http.${decision.route}`,
    category: decision.category,
    status: String(decision.status),
    ...(decision.code ? { code: decision.code } : {}),
  };
}

export function httpFailureResponse(decision: HttpFailureDecision): Response {
  const headers: Record<string, string> = { "Cache-Control": "no-store" };
  if (decision.temporary) headers["Retry-After"] = String(HTTP_RETRY_AFTER_SECONDS);
  const error = decision.temporary ? "database temporarily unavailable" : "internal error";
  return Response.json({ error }, { status: decision.status, headers });
}
