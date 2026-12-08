import { describe, expect, test } from "bun:test";
import { ReconnectingPollStore, type CapacityPollStore } from "../src/capacity-poll";
import {
  HttpFailurePolicy, httpFailureResponse, httpFailureTags, httpRoute, readWithReconnect,
} from "../src/http-failure";
import { ManagedDatabaseError } from "../src/managed/libpq";
import { CONTENTION_ESCALATION_THRESHOLD, MONITOR_REMINDER_MS } from "../src/monitor-failure-policy";

/** A poll store holder whose connections answer `SELECT 1` or fail with `failures[n]`. */
function pollStores(failures: (Error | undefined)[]) {
  const opened: { queries: number; closed: number }[] = [];
  const holder = new ReconnectingPollStore(":memory:", () => {
    const failure = failures[opened.length];
    const probe = { queries: 0, closed: 0 };
    opened.push(probe);
    return {
      db: {
        query: () => ({
          get: () => {
            probe.queries++;
            if (failure) throw failure;
            return { ok: 1 };
          },
        }),
      },
      close: () => { probe.closed++; },
    } as unknown as CapacityPollStore;
  });
  const read = () => holder.use((store) => store.db.query<{ ok: number }, []>("SELECT 1 AS ok").get()?.ok === 1);
  return { holder, opened, read };
}

describe("idempotent reads after a lost connection", () => {
  test("a read whose connection died answers from a fresh connection", () => {
    // SPENDWATCH-4: the first GET after the managed socket died answered 500 and reported.
    const { holder, opened, read } = pollStores([new ManagedDatabaseError("08006", true)]);
    expect(readWithReconnect(read)).toBe(true);
    expect(opened).toHaveLength(2);
    expect(opened[0]).toEqual({ queries: 1, closed: 1 }); // the dead connection is discarded
    expect(opened[1]!.queries).toBe(1);
    holder.close();
  });

  test("a SQL error, a timeout or a second lost connection is not retried again", () => {
    for (const error of [new ManagedDatabaseError("42P01"), new ManagedDatabaseError("57014", true, true)]) {
      const { holder, opened, read } = pollStores([error]);
      expect(() => readWithReconnect(read)).toThrow(error);
      expect(opened).toHaveLength(1);
      holder.close();
    }
    const lost = new ManagedDatabaseError("08006", true);
    const { holder, opened, read } = pollStores([lost, lost, undefined]);
    expect(() => readWithReconnect(read)).toThrow(lost);
    expect(opened).toHaveLength(2); // exactly one retry
    holder.close();
  });
});

describe("HTTP failure report site", () => {
  test("a temporary database state answers 503 and reports once per outage, with a reminder", async () => {
    let now = 0;
    const policy = new HttpFailurePolicy({ now: () => now });
    const lost = new ManagedDatabaseError("08006", true);
    const decisions = Array.from({ length: 5 }, () => policy.note("managed-watermark", lost));

    expect(decisions.map((decision) => decision.status)).toEqual([503, 503, 503, 503, 503]);
    expect(decisions.filter((decision) => decision.report)).toHaveLength(1);
    expect(httpFailureTags(decisions[0]!, "GET")).toEqual({
      component: "http", method: "get", operation: "http.managed-watermark",
      category: "managed-transport", status: "503", code: "08006",
    });
    const response = httpFailureResponse(decisions[0]!);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(await response.json()).toEqual({ error: "database temporarily unavailable" });

    now = MONITOR_REMINDER_MS;
    expect(policy.note("managed-watermark", lost)).toMatchObject({ report: true, reminder: true });
    expect(policy.note("managed-watermark", lost).report).toBe(false);

    // Another route's outage is its own first report, and success ends an outage.
    expect(policy.note("page", lost).report).toBe(true);
    policy.succeeded("managed-watermark");
    expect(policy.note("managed-watermark", lost).report).toBe(true);
  });

  test("a genuine defect still answers 500 and reports every time with its SQLSTATE", async () => {
    const policy = new HttpFailurePolicy();
    const missing = new ManagedDatabaseError("42P01");
    const decisions = [policy.note("page", missing), policy.note("page", missing)];

    expect(decisions.map((decision) => [decision.status, decision.report])).toEqual([[500, true], [500, true]]);
    expect(httpFailureTags(decisions[0]!, "GET")).toMatchObject({
      operation: "http.page", category: "managed-server", code: "42P01", status: "500",
    });
    const response = httpFailureResponse(decisions[0]!);
    expect(response.headers.get("retry-after")).toBeNull();
    expect(await response.json()).toEqual({ error: "internal error" });
    expect(policy.note("static", new Error("/private/path/leak")).category).toBe("error");
  });

  test("routes come from a closed vocabulary, never the request path", () => {
    expect(httpRoute("/api/managed-health")).toBe("managed-health");
    expect(httpRoute("/api/managed-watermark")).toBe("managed-watermark");
    expect(httpRoute("/api/capacity/poll/claim")).toBe("capacity-poll");
    expect(httpRoute("/api/push/subscribe")).toBe("push");
    expect(httpRoute("/index.html")).toBe("page");
    expect(httpRoute("/someone@example.com/secret")).toBe("static");
  });
});

describe("contention bursts on the HTTP path", () => {
  const contended = new ManagedDatabaseError("55P03");
  const burst = (policy: HttpFailurePolicy, count: number, route = "capacity-poll" as const) =>
    Array.from({ length: count }, () => policy.note(route, contended));

  test("three contended failures then a success report nothing, and still answer 503", () => {
    const policy = new HttpFailurePolicy({ now: () => 0 });
    const decisions = burst(policy, CONTENTION_ESCALATION_THRESHOLD - 1);
    expect(decisions.map((d) => [d.status, d.temporary, d.report])).toEqual([[503, true, false], [503, true, false], [503, true, false]]);
    policy.succeeded("capacity-poll");
    expect(burst(policy, CONTENTION_ESCALATION_THRESHOLD - 1).some((d) => d.report)).toBe(false);
  });

  test("four consecutive contended failures report exactly once", () => {
    const policy = new HttpFailurePolicy({ now: () => 0 });
    const decisions = burst(policy, 8);
    expect(decisions.map((d) => d.report)).toEqual([false, false, false, true, false, false, false, false]);
    expect(decisions[3]).toMatchObject({ status: 503, reminder: false });
  });

  test("the rate bound spans bursts separated by a success", () => {
    let now = 0;
    const policy = new HttpFailurePolicy({ now: () => now });
    expect(burst(policy, 4).filter((d) => d.report)).toHaveLength(1);
    policy.succeeded("capacity-poll");
    now = MONITOR_REMINDER_MS - 1;
    expect(burst(policy, 4).some((d) => d.report)).toBe(false);
    policy.succeeded("capacity-poll");
    now = MONITOR_REMINDER_MS;
    const later = burst(policy, 4);
    expect(later.filter((d) => d.report)).toHaveLength(1);
    expect(later[3]).toMatchObject({ report: true });
  });

  test("a sustained contended outage sends a reminder after the window", () => {
    let now = 0;
    const policy = new HttpFailurePolicy({ now: () => now });
    expect(burst(policy, 4).filter((d) => d.report)).toHaveLength(1);
    now = MONITOR_REMINDER_MS;
    expect(policy.note("capacity-poll", contended)).toMatchObject({ report: true, reminder: true });
    expect(policy.note("capacity-poll", contended).report).toBe(false);
  });

  test("transport and timeout failures still report on the first failure", () => {
    const policy = new HttpFailurePolicy({ now: () => 0 });
    expect(policy.note("page", new ManagedDatabaseError("08006", true))).toMatchObject({ status: 503, report: true });
    expect(policy.note("push", new ManagedDatabaseError("57014", true, true))).toMatchObject({ status: 503, report: true });
    expect(policy.note("page", new ManagedDatabaseError("08006", true)).report).toBe(false);
  });

  test("a genuine defect still answers 500 and reports every time", () => {
    const policy = new HttpFailurePolicy({ now: () => 0 });
    expect([1, 2, 3].map(() => policy.note("capacity-poll", new ManagedDatabaseError("42P01"))).every((d) => d.status === 500 && d.report)).toBe(true);
  });
});
