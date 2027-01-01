import { CAPACITY_WATERMARK_QUERY } from "./capacity-db";
import { resolve, sep } from "node:path";
import * as webpush from "web-push";
import { NOTIFICATION_BADGE, NOTIFICATION_ICON } from "./branding";
import { loadCapacityDashboard } from "./capacity-dashboard";
import { createCapacityPageRenderer } from "./capacity-page";
import { handleCapacityPoll, ReconnectingPollStore } from "./capacity-poll";
import { handleSignInPublish } from "./antigravity-signin-store";
import { recordPollReading } from "./capacity-poll-history";
import {
  PushStore, ReconnectingPushStore, type PendingPushDelivery, type StoredPushSubscription,
} from "./push-store";
import { SERVICE_WORKER_SOURCE } from "./service-worker";
import { reportOperationalError } from "./telemetry";
import {
  HttpFailurePolicy, httpFailureResponse, httpFailureTags, httpRoute, readWithReconnect,
} from "./http-failure";
import { managedDeploymentMode } from "./database";
import {
  MonitorFailurePolicy,
  monitorFailureLine,
  type MonitorFailureDecision,
  type MonitorStage,
} from "./monitor-failure-policy";

export interface DashboardServerOptions {
  host: string;
  port: number;
  publicDir: string;
  capacityPath: string;
  databasePath: string;
  vapidSubject: string;
  pollMs?: number;
}

/** The browsers' own push services. Anything else would make this server call a host of the caller's choice. */
const PUSH_SERVICES = ["fcm.googleapis.com", "push.services.mozilla.com", "push.apple.com", "notify.windows.com"];

export function isPushService(endpoint: string): boolean {
  let url: URL;
  try { url = new URL(endpoint); } catch { return false; }
  return url.protocol === "https:" && !url.port && !url.username && !url.password &&
    PUSH_SERVICES.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
}

function validSubscription(value: unknown): value is StoredPushSubscription {
  if (!value || typeof value !== "object") return false;
  const subscription = value as Record<string, unknown>;
  const keys = subscription.keys as Record<string, unknown> | undefined;
  return typeof subscription.endpoint === "string" && subscription.endpoint.length < 4096 && subscription.endpoint.startsWith("https://") &&
    Boolean(keys) && typeof keys!.p256dh === "string" && keys!.p256dh.length < 1024 &&
    typeof keys!.auth === "string" && keys!.auth.length < 1024;
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

function postAllowed(request: Request): boolean {
  if (request.method !== "POST") return true;
  if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") return false;
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin") return false;
  const origin = request.headers.get("origin");
  return !origin || new URL(origin).host === new URL(request.url).host;
}

function notificationPayload(delivery: PendingPushDelivery): string {
  const provider = delivery.provider.charAt(0).toUpperCase() + delivery.provider.slice(1);
  const title = delivery.threshold === 0
    ? "Weekly capacity gone"
    : `${delivery.threshold}% weekly capacity left`;
  return JSON.stringify({
    title,
    body: `${provider} · ${delivery.account}`,
    tag: `spendwatch:${delivery.provider}:${delivery.account.toLowerCase()}:${delivery.resetKey}:${delivery.threshold}`,
    url: "/",
    icon: NOTIFICATION_ICON,
    badge: NOTIFICATION_BADGE,
    requireInteraction: delivery.threshold <= 5,
  });
}

export interface PushTestResult {
  sent: number;
  failed: number;
  disabled: number;
}

function configureVapid(store: PushStore, subject: string): { publicKey: string; privateKey: string } {
  let publicKey = store.config("vapid_public_key");
  let privateKey = store.config("vapid_private_key");
  if (!publicKey || !privateKey) {
    const generated = webpush.generateVAPIDKeys();
    publicKey = generated.publicKey;
    privateKey = generated.privateKey;
    store.setConfig("vapid_public_key", publicKey);
    store.setConfig("vapid_private_key", privateKey);
  }
  webpush.setVapidDetails(subject, publicKey, privateKey);
  return { publicKey, privateKey };
}

export async function testBackgroundPush(databasePath: string, vapidSubject: string): Promise<PushTestResult> {
  if (managedDeploymentMode() === "staging") throw new Error("Notifications are disabled in staging");
  const store = new PushStore(databasePath);
  const result: PushTestResult = { sent: 0, failed: 0, disabled: 0 };
  try {
    configureVapid(store, vapidSubject);
    await Promise.all(store.enabledSubscriptions().map(async (subscription) => {
      try {
        await webpush.sendNotification(subscription, JSON.stringify({
          title: "Spendwatch background test",
          body: "This arrived without the dashboard being open.",
          tag: "spendwatch:background-test",
          url: "/",
          icon: NOTIFICATION_ICON,
          badge: NOTIFICATION_BADGE,
        }), { TTL: 60, urgency: "normal" });
        result.sent++;
      } catch (error) {
        result.failed++;
        const statusCode = Number((error as { statusCode?: unknown }).statusCode);
        if (statusCode === 404 || statusCode === 410) {
          store.disableSubscription(subscription.endpoint, Date.now());
          result.disabled++;
        }
      }
    }));
    return result;
  } finally {
    store.close();
  }
}

export interface CapacityMonitorOptions {
  capacityPath: string;
  store: Pick<ReconnectingPushStore, "use">;
  /** Hands the pending alert deliveries to Web Push. Must settle: it never rejects. */
  deliver?: (deliveries: PendingPushDelivery[]) => Promise<unknown>;
  policy?: MonitorFailurePolicy;
  reportFailure?: (error: unknown, decision: MonitorFailureDecision) => unknown;
  log?: (line: string) => void;
}

/**
 * One capacity check: read the published capacity file, record what it says, then hand any
 * pending alert to `deliver`. It is called on a timer and on start by `serveDashboard`, and
 * directly by tests that drive a real tick.
 *
 * Nothing here retries or replays a failed statement: the next tick issues it again and the
 * managed store reopens a fresh connection on its next call. What a failure costs is decided
 * by `MonitorFailurePolicy`, so a persistent fault reports once per stage plus a periodic
 * reminder instead of once per tick.
 */
export function createCapacityMonitor(
  options: CapacityMonitorOptions,
): { tick: () => Promise<void>; policy: MonitorFailurePolicy } {
  const policy = options.policy ?? new MonitorFailurePolicy();
  const reportFailure = options.reportFailure ?? ((error, decision) => void reportOperationalError(
    "spendwatch.monitor.failure",
    error,
    {
      component: "capacity",
      stage: decision.stage,
      category: decision.category,
      operation: `capacity.${decision.stage}.${decision.category}`,
      ...(decision.code ? { code: decision.code, error_code: decision.code } : {}),
    },
  ));
  const log = options.log ?? ((line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`));
  let monitoring = false;

  const tick = async (): Promise<void> => {
    if (managedDeploymentMode() === "staging") return;
    if (monitoring) return;
    monitoring = true;
    let stage: MonitorStage = "load-capacity";
    try {
      const accounts = loadCapacityDashboard([options.capacityPath]).accounts;
      stage = "observe";
      options.store.use((store) => store.observe(accounts, Date.now()));
      stage = "pending-deliveries";
      const deliveries = options.store.use((store) => store.pendingDeliveries());
      // The monitor's own work is done; a delivery failure reports under its own event.
      policy.succeeded();
      await (options.deliver?.(deliveries) ?? Promise.resolve());
    } catch (error) {
      const decision = policy.note(stage, error);
      if (decision.report) reportFailure(error, decision);
      if (decision.log) log(monitorFailureLine(decision));
    } finally {
      monitoring = false;
    }
  };

  return { tick, policy };
}

export async function serveDashboard(options: DashboardServerOptions): Promise<never> {
  const pushes = new ReconnectingPushStore(options.databasePath);
  const capacityPolls = new ReconnectingPollStore(options.databasePath);
  const { publicKey } = pushes.use((store) => configureVapid(store, options.vapidSubject));

  const send = async (delivery: PendingPushDelivery): Promise<void> => {
    if (managedDeploymentMode() === "staging") throw new Error("Notifications are disabled in staging");
    try {
      await webpush.sendNotification(
        { endpoint: delivery.endpoint, keys: delivery.keys },
        notificationPayload(delivery),
        { TTL: 3600, urgency: delivery.threshold <= 5 ? "high" : "normal" },
      );
      pushes.use((store) => store.markSent(delivery.eventId, delivery.endpoint, Date.now()));
    } catch (error) {
      const statusCode = Number((error as { statusCode?: unknown }).statusCode);
      if (statusCode !== 404 && statusCode !== 410) {
        void reportOperationalError("spendwatch.push.delivery-failure", error, {
          component: "push",
          status: Number.isFinite(statusCode) ? String(statusCode) : "unknown",
        });
      }
      pushes.use((store) => store.markFailed(
        delivery.eventId, delivery.endpoint, String(error), statusCode === 404 || statusCode === 410, Date.now(),
      ));
    }
  };

  const capacityMonitor = createCapacityMonitor({
    capacityPath: options.capacityPath,
    store: pushes,
    deliver: async (deliveries) => { await Promise.allSettled(deliveries.map(send)); },
  });

  const publicRoot = resolve(options.publicDir);
  const renderCapacityPage = createCapacityPageRenderer(options.capacityPath, options.databasePath);
  const httpFailures = new HttpFailurePolicy();
  Bun.serve({
    hostname: options.host,
    port: options.port,
    async fetch(request) {
      const route = httpRoute(new URL(request.url).pathname);
      try {
      const url = new URL(request.url);
      if (url.pathname === "/api/managed-health" && managedDeploymentMode()) {
        const healthy = readWithReconnect(() => capacityPolls.use(
          (polls) => polls.db.query<{ ok: number }, []>("SELECT 1 AS ok").get()?.ok === 1,
        ));
        httpFailures.succeeded(route);
        return json({ ready: healthy }, healthy ? 200 : 503);
      }
      if (url.pathname === "/api/managed-watermark" && managedDeploymentMode() && request.method === "GET") {
        const device = url.searchParams.get("device") ?? "";
        if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(device)) return json({ error: "invalid device" }, 400);
        const row = readWithReconnect(() => capacityPolls.use((polls) => polls.db.query<{ sampled_at_ms: number }, [string]>(
          CAPACITY_WATERMARK_QUERY,
        ).get(JSON.stringify([device]))));
        httpFailures.succeeded(route);
        return json({ afterMs: Math.max(0, (row?.sampled_at_ms ?? 0) - 2 * 86_400_000) });
      }
      if (url.pathname === "/api/capacity/poll/signin" && request.method === "POST") {
        if (!postAllowed(request)) return json({ error: "same-origin JSON required" }, 403);
        const response = await handleSignInPublish(request, capacityPolls);
        httpFailures.succeeded(route);
        return response;
      }
      if (["/api/capacity/poll/claim", "/api/capacity/poll/complete", "/api/capacity/poll/publish"].includes(url.pathname) &&
          request.method === "POST") {
        if (!postAllowed(request)) return json({ error: "same-origin JSON required" }, 403);
        const response = await handleCapacityPoll(request, capacityPolls, (store, snapshot) => recordPollReading(store.db, snapshot));
        httpFailures.succeeded(route);
        return response;
      }
      if (url.pathname === "/api/push/config" && request.method === "GET") {
        return json({ publicKey, thresholds: [30, 15, 10, 5, 0] });
      }
      if (["/api/push/status", "/api/push/subscribe", "/api/push/unsubscribe"].includes(url.pathname) && request.method === "POST") {
        if (!postAllowed(request)) return json({ error: "same-origin JSON required" }, 403);
        if (Number(request.headers.get("content-length") ?? 0) > 8192) return json({ error: "request too large" }, 413);
        const body = await request.json().catch(() => undefined) as { subscription?: unknown } | undefined;
        if (!validSubscription(body?.subscription)) return json({ error: "invalid push subscription" }, 400);
        const subscription = body.subscription;
        if (url.pathname.endsWith("status")) {
          const status = pushes.use((store) => store.subscriptionStatus(subscription.endpoint));
          return json({ subscribed: Boolean(status?.enabled), verified: Boolean(status?.enabled && status.verified) });
        }
        if (url.pathname.endsWith("unsubscribe")) {
          pushes.use((store) => store.disableSubscription(subscription.endpoint, Date.now()));
          return json({ ok: true });
        }
        if (!isPushService(subscription.endpoint)) return json({ error: "unknown push service" }, 400);
        if (managedDeploymentMode() === "staging") return json({ error: "Notifications are disabled in staging" }, 503);
        pushes.use((store) => store.upsertSubscription(
          subscription, request.headers.get("user-agent") ?? undefined, Date.now(),
        ));
        try {
          await webpush.sendNotification(subscription, JSON.stringify({
            title: "Spendwatch alerts ready",
            body: "Background alerts work even while the dashboard is closed.",
            tag: "spendwatch:ready",
            url: "/",
            icon: NOTIFICATION_ICON,
            badge: NOTIFICATION_BADGE,
          }), { TTL: 60, urgency: "normal" });
          pushes.use((store) => store.markSubscriptionVerified(subscription.endpoint, Date.now()));
          return json({ ok: true, testSent: true });
        } catch (error) {
          void reportOperationalError("spendwatch.push.test-failure", error, {
            component: "push",
          });
          return json({ error: `subscription saved, but the test notification could not be delivered` }, 502);
        }
      }
      if (url.pathname === "/sw.js") {
        return new Response(SERVICE_WORKER_SOURCE, {
          headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache, no-store" },
        });
      }
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
      if (url.pathname === "/" || url.pathname === "/index.html") {
        const html = readWithReconnect(() => renderCapacityPage());
        httpFailures.succeeded(route);
        return new Response(request.method === "HEAD" ? null : html, {
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
        });
      }
      let pathname: string;
      try { pathname = decodeURIComponent(url.pathname); } catch { return new Response("Bad path", { status: 400 }); }
      const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const filePath = resolve(publicRoot, relativePath);
      if (filePath !== publicRoot && !filePath.startsWith(publicRoot + sep)) return new Response("Forbidden", { status: 403 });
      const file = Bun.file(filePath);
      if (!await file.exists()) return new Response("Not found", { status: 404 });
      return new Response(request.method === "HEAD" ? null : file, {
        headers: { "Cache-Control": "private, no-store" },
      });
      } catch (error) {
        const decision = httpFailures.note(route, error);
        if (decision.report) {
          void reportOperationalError("spendwatch.http.failure", error, httpFailureTags(decision, request.method));
        }
        return httpFailureResponse(decision);
      }
    },
  });
  process.stdout.write(`Spendwatch server listening on http://${options.host}:${options.port}\n`);
  await capacityMonitor.tick();
  setInterval(() => void capacityMonitor.tick(), options.pollMs ?? 15_000);
  return await new Promise<never>(() => {});
}
