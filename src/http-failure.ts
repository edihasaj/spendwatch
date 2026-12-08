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
 * state answers 503 with `Retry-After`. A lost socket or a timeout reports once per route and
 * category per outage, with a reminder while it lasts. Writer-lock contention (`55P03`, a
 * deferred writer, SQLite busy) is a brief burst the client already retries, so it reports only
 * at the fourth consecutive contended failure on the route, and then at most once per reminder
 * window even when a success separated two bursts, as the capacity monitor does. A sustained
 * contended outage still sends a reminder per window. Anything else still answers 500 and reports every time,
 * now with the route, category and exact SQLSTATE. Raw error text never leaves this module.
 */
import {
  classifyMonitorError, CONTENTION_ESCALATION_THRESHOLD, MONITOR_REMINDER_MS, type MonitorFailureCategory,
} from "./monitor-failure-policy";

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

const CONTENTION_CATEGORIES = new Set<string>(["managed-lock-contention", "managed-writer-deferred", "sqlite-busy"]);

function isContentionKey(key: string): boolean {
  return CONTENTION_CATEGORIES.has(key.slice(key.indexOf(":") + 1));
}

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
  /** When this route and category last reported; contention keeps it across successes. */
  reportedAtMs?: number;
  /** Consecutive contended failures since the last success on the route. */
  consecutive: number;
  /** A report was already sent in the current outage, so the next one is a reminder. */
  reportedInOutage: boolean;
}

/**
 * Per route and category. A lost socket or timeout reports on the first failure of an outage,
 * stays quiet on repeats, and reminds once per `reminderMs`; a successful request on the route
 * ends the outage. Contention waits for `CONTENTION_ESCALATION_THRESHOLD` consecutive failures,
 * and its report time survives successes so bursts cannot report more than once per
 * `reminderMs`. Bounded by the closed vocabularies above.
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
    let episode = this.episodes.get(key);
    if (!episode) {
      episode = { consecutive: 0, reportedInOutage: false };
      this.episodes.set(key, episode);
    }
    episode.consecutive++;
    const due = episode.reportedAtMs === undefined || now - episode.reportedAtMs >= this.reminderMs;
    const ready = classified.contention ? episode.consecutive >= CONTENTION_ESCALATION_THRESHOLD : true;
    const report = ready && due;
    const reminder = report && episode.reportedInOutage;
    if (report) {
      episode.reportedAtMs = now;
      episode.reportedInOutage = true;
    }
    return { ...base, status: 503, report, reminder };
  }

  succeeded(route: HttpRoute): void {
    for (const [key, episode] of this.episodes) {
      if (!key.startsWith(`${route}:`)) continue;
      // Contention keeps its report time so the rate bound spans bursts; the rest is forgotten.
      if (episode.reportedAtMs === undefined || !isContentionKey(key)) this.episodes.delete(key);
      else {
        episode.consecutive = 0;
        episode.reportedInOutage = false;
      }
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
