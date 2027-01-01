import { Database } from "./database";
import { crossedWeeklyThreshold, type WeeklyAlertThreshold } from "./capacity-alerts";
import type { CodexLimitAccount } from "./limits";
import { ManagedDatabaseError, ManagedWriterDeferredError } from "./managed/libpq";
import { ManagedPostgresDatabase } from "./managed/postgres-db";

/** About an hour of retries: long enough for an outage, short enough not to knock on a dead address for ever. */
const MAX_ATTEMPTS = 60;

const PUSH_SCHEMA = `
CREATE TABLE IF NOT EXISTS push_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  verified_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS push_account_state (
  provider TEXT NOT NULL,
  account_key TEXT NOT NULL,
  account_label TEXT NOT NULL,
  reset_key TEXT NOT NULL,
  last_left INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY(provider, account_key, reset_key)
);
CREATE TABLE IF NOT EXISTS push_threshold_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  account_key TEXT NOT NULL,
  account_label TEXT NOT NULL,
  reset_key TEXT NOT NULL,
  threshold INTEGER NOT NULL,
  remaining_percent INTEGER NOT NULL,
  triggered_at_ms INTEGER NOT NULL,
  UNIQUE(provider, account_key, reset_key, threshold)
);
CREATE TABLE IF NOT EXISTS push_deliveries (
  event_id INTEGER NOT NULL REFERENCES push_threshold_events(id),
  endpoint TEXT NOT NULL REFERENCES push_subscriptions(endpoint),
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at_ms INTEGER,
  last_error TEXT,
  sent_at_ms INTEGER,
  PRIMARY KEY(event_id, endpoint)
);
CREATE INDEX IF NOT EXISTS idx_push_delivery_pending ON push_deliveries(status, event_id);
`;

export interface StoredPushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PendingPushDelivery extends StoredPushSubscription {
  eventId: number;
  provider: string;
  account: string;
  resetKey: string;
  threshold: WeeklyAlertThreshold;
  remainingPercent: number;
}

interface AccountStateRow { lastLeft: number }
interface PersistedAccountRow { label: string; lastLeft: number }
interface EventRow { id: number }
export interface PushSubscriptionStatus { enabled: boolean; verified: boolean }

/**
 * One weekly window of one observed account, reduced to the identity, label and
 * rounded remaining value that `observe` compares against persisted state.
 */
interface WatchedWindow {
  provider: string;
  accountKey: string;
  label: string;
  resetKey: string;
  remaining: number;
}

function watchedWindows(accounts: CodexLimitAccount[]): WatchedWindow[] {
  const windows: WatchedWindow[] = [];
  for (const account of accounts) {
    const weekly = account.weekly;
    if (!weekly) continue;
    windows.push({
      provider: account.provider,
      accountKey: account.email.toLowerCase(),
      label: account.email,
      resetKey: weekly.resetsAt ?? `window-${weekly.windowMinutes}`,
      remaining: Math.max(0, Math.min(100, Math.round(100 - weekly.usedPercent))),
    });
  }
  return windows;
}

/**
 * True only when the managed PostgreSQL connection itself failed. The managed
 * layer closes its connection after a transport error and never reopens it, so
 * every later call on the same store throws the same transport error.
 * Ordinary failures (constraints, bad input, SQLite contention) are not a
 * reason to reconnect, which keeps a persistent logic error from reopening the
 * connection and re-running its setup statements on every monitor tick.
 */
export function isDeadConnectionError(error: unknown): boolean {
  return error instanceof ManagedDatabaseError && error.transport;
}

/**
 * Holds the shared push store for a long-running server and replaces it after
 * its connection died. The failed statement is never replayed: the caller sees
 * the error and the next call opens a fresh store. A notification sent before
 * a failed `markSent` is sent again on the next monitor tick (at least once).
 */
export class ReconnectingPushStore {
  private current?: PushStore;

  constructor(
    private readonly path: string,
    private readonly open: (path: string) => PushStore = (value) => new PushStore(value),
  ) {}

  use<T>(run: (store: PushStore) => T): T {
    try {
      this.current ??= this.open(this.path);
      return run(this.current);
    } catch (error) {
      if (isDeadConnectionError(error)) this.close();
      throw error;
    }
  }

  close(): void {
    const store = this.current;
    this.current = undefined;
    try { store?.close(); } catch { /* The connection is already gone. */ }
  }
}

export class PushStore {
  readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 10000;");
    this.db.exec(PUSH_SCHEMA);
    const subscriptionColumns = this.db.query<{ name: string }, []>("PRAGMA table_info(push_subscriptions)").all();
    if (!subscriptionColumns.some((column) => column.name === "verified_at_ms")) {
      this.db.exec("ALTER TABLE push_subscriptions ADD COLUMN verified_at_ms INTEGER;");
    }
  }

  close(): void {
    this.db.close();
  }

  config(key: string): string | undefined {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM push_config WHERE key = ?").get(key)?.value;
  }

  setConfig(key: string, value: string): void {
    this.db.query("INSERT INTO push_config(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
  }

  upsertSubscription(subscription: StoredPushSubscription, userAgent: string | undefined, nowMs: number): void {
    this.db.query(`
      INSERT INTO push_subscriptions(endpoint, p256dh, auth, user_agent, enabled, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth,
        user_agent=excluded.user_agent, enabled=1, updated_at_ms=excluded.updated_at_ms
    `).run(subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth, userAgent ?? null, nowMs, nowMs);
  }

  disableSubscription(endpoint: string, nowMs: number): void {
    this.db.query("UPDATE push_subscriptions SET enabled=0, updated_at_ms=? WHERE endpoint=?").run(nowMs, endpoint);
  }

  subscriptionStatus(endpoint: string): PushSubscriptionStatus | undefined {
    const row = this.db.query<{ enabled: number; verifiedAtMs: number | null }, [string]>(`
      SELECT enabled, verified_at_ms AS verifiedAtMs FROM push_subscriptions WHERE endpoint=?
    `).get(endpoint);
    return row ? { enabled: Boolean(row.enabled), verified: row.verifiedAtMs !== null } : undefined;
  }

  markSubscriptionVerified(endpoint: string, nowMs: number): void {
    this.db.query(`
      UPDATE push_subscriptions SET verified_at_ms=COALESCE(verified_at_ms, ?), updated_at_ms=?
      WHERE endpoint=? AND enabled=1
    `).run(nowMs, nowMs, endpoint);
  }

  enabledSubscriptions(): StoredPushSubscription[] {
    return this.db.query<{ endpoint: string; p256dh: string; auth: string }, []>(`
      SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE enabled=1 ORDER BY created_at_ms
    `).all().map((row) => ({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }));
  }

  observe(accounts: CodexLimitAccount[], nowMs: number): number {
    const windows = watchedWindows(accounts);
    if (!(this.db instanceof ManagedPostgresDatabase)) {
      // Native SQLite keeps the blocking transaction unchanged.
      let created = 0;
      this.db.transaction(() => { created = this.applyWindows(windows, nowMs); })();
      return created;
    }
    // Steady state: an unchanged poll needs no writer lock, no transaction and
    // no write. The managed monitor must never stall the Bun event loop behind
    // another managed writer, so only a real change takes the shared writer
    // lock, and that lock is taken without waiting: a busy writer defers this
    // tick instead of holding it for the full ten-second lock timeout. The
    // deferral reports PostgreSQL's own lock_not_available code, which the
    // monitor already treats as contention and retries on the next tick; the
    // statements are never replayed here (see ReconnectingPushStore) and no
    // transaction or mutation was started. The writer path re-reads state
    // inside its transaction and never reuses the unlocked comparison.
    if (this.matchesPersistedWindows(windows)) return 0;
    let created = 0;
    if (!this.db.tryTransactionNonblocking(() => { created = this.applyWindows(windows, nowMs); })) {
      throw new ManagedWriterDeferredError();
    }
    return created;
  }

  /**
   * Read-only check without the writer lock: every window's identity, label and
   * rounded remaining value equal the persisted row. Then the transition is a
   * no-op, because a threshold needs the value to change. A missing row or any
   * mismatch sends the observation to the locked writer path. With duplicate
   * identities in one observation, a match on every copy means each sequential
   * step would also be a no-op, so the result is the same as the writer path.
   */
  private matchesPersistedWindows(windows: WatchedWindow[]): boolean {
    const matched = new Map<string, WatchedWindow>();
    return windows.every((window) => {
      const identity = JSON.stringify([window.provider, window.accountKey, window.resetKey]);
      const earlier = matched.get(identity);
      if (earlier) return earlier.label === window.label && earlier.remaining === window.remaining;
      const row = this.db.query<PersistedAccountRow, [string, string, string]>(`
        SELECT account_label AS label, last_left AS lastLeft FROM push_account_state
        WHERE provider=? AND account_key=? AND reset_key=?
      `).get(window.provider, window.accountKey, window.resetKey);
      if (!row || row.label !== window.label || row.lastLeft !== window.remaining) return false;
      matched.set(identity, window);
      return true;
    });
  }

  /** The sequential transition for each window, run inside one write transaction. */
  private applyWindows(windows: WatchedWindow[], nowMs: number): number {
    let created = 0;
    for (const window of windows) {
      const state = this.db.query<AccountStateRow, [string, string, string]>(`
        SELECT last_left AS lastLeft FROM push_account_state
        WHERE provider=? AND account_key=? AND reset_key=?
      `).get(window.provider, window.accountKey, window.resetKey);
      if (!state) {
        this.db.query(`
          INSERT INTO push_account_state(provider, account_key, account_label, reset_key, last_left, updated_at_ms)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(window.provider, window.accountKey, window.label, window.resetKey, window.remaining, nowMs);
        continue;
      }
      const threshold = crossedWeeklyThreshold(state.lastLeft, window.remaining);
      if (threshold !== undefined) {
        const result = this.db.query(`
          INSERT OR IGNORE INTO push_threshold_events(
            provider, account_key, account_label, reset_key, threshold, remaining_percent, triggered_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(window.provider, window.accountKey, window.label, window.resetKey, threshold, window.remaining, nowMs);
        if (result.changes > 0) {
          const event = this.db.query<EventRow, [string, string, string, number]>(`
            SELECT id FROM push_threshold_events
            WHERE provider=? AND account_key=? AND reset_key=? AND threshold=?
          `).get(window.provider, window.accountKey, window.resetKey, threshold)!;
          this.db.query(`
            INSERT OR IGNORE INTO push_deliveries(event_id, endpoint)
            SELECT ?, endpoint FROM push_subscriptions WHERE enabled=1
          `).run(event.id);
          created++;
        }
      }
      this.db.query(`
        UPDATE push_account_state SET account_label=?, last_left=?, updated_at_ms=?
        WHERE provider=? AND account_key=? AND reset_key=?
      `).run(window.label, window.remaining, nowMs, window.provider, window.accountKey, window.resetKey);
    }
    return created;
  }

  pendingDeliveries(): PendingPushDelivery[] {
    return this.db.query<{
      eventId: number; endpoint: string; p256dh: string; auth: string; provider: string;
      account: string; resetKey: string; threshold: WeeklyAlertThreshold; remainingPercent: number;
    }, []>(`
      SELECT d.event_id AS eventId, d.endpoint, s.p256dh, s.auth,
        e.provider, e.account_label AS account, e.reset_key AS resetKey,
        e.threshold, e.remaining_percent AS remainingPercent
      FROM push_deliveries d
      JOIN push_subscriptions s ON s.endpoint=d.endpoint AND s.enabled=1
      JOIN push_threshold_events e ON e.id=d.event_id
      WHERE d.status='pending'
      ORDER BY e.triggered_at_ms, d.endpoint
    `).all().map((row) => ({
      ...row,
      keys: { p256dh: row.p256dh, auth: row.auth },
    }));
  }

  markSent(eventId: number, endpoint: string, nowMs: number): void {
    this.db.query(`
      UPDATE push_deliveries SET status='sent', attempts=attempts+1,
        last_attempt_at_ms=?, last_error=NULL, sent_at_ms=? WHERE event_id=? AND endpoint=?
    `).run(nowMs, nowMs, eventId, endpoint);
    this.markSubscriptionVerified(endpoint, nowMs);
  }

  markFailed(eventId: number, endpoint: string, error: string, gone: boolean, nowMs: number): void {
    this.db.query(`
      UPDATE push_deliveries SET status=CASE WHEN attempts+1>=? THEN ? ELSE ? END, attempts=attempts+1,
        last_attempt_at_ms=?, last_error=? WHERE event_id=? AND endpoint=?
    `).run(MAX_ATTEMPTS, gone ? "gone" : "failed", gone ? "gone" : "pending", nowMs, error.slice(0, 300), eventId, endpoint);
    if (gone) this.disableSubscription(endpoint, nowMs);
  }
}
