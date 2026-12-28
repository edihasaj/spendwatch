import { describe, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { normalizeCodexLimits, predictWindow, renderLimitsHtml, renderLimitsText, type CodexLimitAccount } from "../src/limits";
import { normalizeSourceHealth } from "../src/capacity-dashboard";
import { buildUtilizationPlans, recommendAccount } from "../src/capacity-planner";
import type { GeminiQuotaRow } from "../src/gemini-quota";

const sample = [
  {
    account: "work@example.com",
    provider: "codex",
    usage: {
      accountEmail: "work@example.com",
      accountOrganization: "Personal",
      loginMethod: "pro",
      quotaPool: "codex_albatross",
      primary: {
        usedPercent: 23,
        resetsAt: "2026-08-09T22:00:00Z",
        windowMinutes: 300,
      },
      secondary: {
        usedPercent: 14,
        resetsAt: "2026-08-15T20:29:49Z",
        windowMinutes: 10080,
      },
      updatedAt: "2026-08-09T20:49:38Z",
    },
    devices: ["studio"],
    pace: {
      primary: {
        deltaPercent: -5,
        expectedUsedPercent: 28,
        etaSeconds: 12_000,
        willLastToReset: true,
      },
      secondary: {
        deltaPercent: 3,
        expectedUsedPercent: 11,
        etaSeconds: 7200,
        willLastToReset: false,
      },
    },
  },
  {
    account: "personal@example.com",
    provider: "codex",
    usage: {
      accountEmail: "personal@example.com",
      loginMethod: "plus",
      primary: null,
      secondary: {
        usedPercent: 60,
        resetsAt: "2026-08-14T20:00:00Z",
        windowMinutes: 10080,
      },
      updatedAt: "2026-08-09T20:50:00Z",
    },
  },
];

describe("Codex limits", () => {
  test("renders OpenRouter balance, shared-key counters, and bounded history separately", () => {
    const totals = (costUsd: number, requests: number) => ({
      costUsd,
      requests,
      promptTokens: 1_000,
      completionTokens: 250,
      reasoningTokens: 100,
      cachedTokens: 50,
    });
    const accounts = normalizeCodexLimits([{
      provider: "openrouter",
      account: "OpenRouter account",
      usage: {
        accountEmail: "OpenRouter account",
        loginMethod: "Pay as you go",
        updatedAt: "2026-10-26T18:00:00Z",
      },
      devices: ["Mac Studio", "MacBook"],
      openrouter: {
        balanceUsd: 4.24903122,
        totalCreditsUsd: 5,
        totalUsageUsd: 0.75096878,
        keyUsage: {
          label: "Shared inference key",
          dailyUsd: 0.01,
          weeklyUsd: 0.05,
          monthlyUsd: 0.1,
          allTimeUsd: 0.1,
          limitUsd: 2,
          remainingUsd: 1.9,
          expiresAt: "2027-01-01T00:00:00Z",
        },
        history: {
          updatedAt: "2026-10-26T18:00:00Z",
          availableFrom: "2026-09-25T00:00:00Z",
          availableThrough: "2026-10-25T00:00:00Z",
          retainedFrom: "2026-09-25T00:00:00Z",
          totals: totals(0.271415, 7_835),
          days: [{ date: "2026-09-27", ...totals(0.149656, 4_625) }],
          months: [{ month: "2026-09", ...totals(0.271415, 7_835) }],
          models: [{ model: "typesafe/jev-1.13", ...totals(0.24954, 6_268) }],
          machineAttribution: "unattributed",
        },
      },
    }]);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({ provider: "openrouter", plan: "Pay as you go", name: "OpenRouter" });
    const now = Date.parse("2026-10-26T18:01:00Z");
    const html = renderLimitsHtml(accounts, { generatedAt: now });
    const card = html.slice(html.indexOf('data-account-key="openrouter:'), html.indexOf("</article>", html.indexOf('data-account-key="openrouter:')));
    expect(card).toContain("Prepaid balance");
    expect(card).toContain("$4.249");
    expect(card).toContain("$5 purchased");
    expect(card).toContain("$0.751 account billed");
    expect(card).toContain("Shared inference key");
    expect(card).toContain("Today");
    expect(card).toContain("Week");
    expect(card).toContain("Month");
    expect(card).toContain("$0.10 all time");
    expect(card).toContain("$1.90 of $2 left");
    expect(card).toContain("Collected on mac studio, macbook");
    expect(card).toContain("Completed-day history");
    expect(card).toContain("2026-09-27");
    expect(card).toContain("Unattributed across machines");
    expect(card).not.toContain("progressbar");
    expect(html).not.toContain('data-utilization-key="openrouter:');
    expect(renderLimitsText(accounts, now)).toContain("OpenRouter · OpenRouter account\t$4.249 left");
  });

  test("drops malformed OpenRouter money, dates, key caps, and history", () => {
    const base = {
      provider: "openrouter",
      account: "OpenRouter account",
      usage: { accountEmail: "OpenRouter account", loginMethod: "Pay as you go", updatedAt: "2026-10-26T18:00:00Z" },
    };
    expect(normalizeCodexLimits([{ ...base, openrouter: { balanceUsd: -1, totalCreditsUsd: 5, totalUsageUsd: 1 } }])).toEqual([]);
    const accounts = normalizeCodexLimits([{
      ...base,
      openrouter: {
        balanceUsd: 4,
        totalCreditsUsd: 5,
        totalUsageUsd: 1,
        keyUsage: { label: "shared", dailyUsd: 1, weeklyUsd: 1, monthlyUsd: 1, allTimeUsd: 1, limitUsd: 1, remainingUsd: 2 },
        history: {
          updatedAt: "invalid", availableFrom: "1900-01-01T00:00:00Z", availableThrough: "2026-10-25T00:00:00Z",
          totals: { costUsd: 1, requests: 1, promptTokens: 1, completionTokens: 1, reasoningTokens: 0, cachedTokens: 0 },
          days: [], months: [], models: [], machineAttribution: "unattributed",
        },
      },
    }]);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.openrouter?.keyUsage).toBeUndefined();
    expect(accounts[0]?.openrouter?.history).toBeUndefined();
  });

  test("names and sorts accounts alphabetically", () => {
    const accounts = normalizeCodexLimits(sample);
    expect(accounts.map((account) => account.email)).toEqual([
      "personal@example.com",
      "work@example.com",
    ]);
    expect(accounts.map((account) => account.name)).toEqual(["Codex Primary", "Codex Secondary"]);
    expect(accounts[1].plan).toBe("Pro");
    expect(accounts[1].quotaPool).toBe("codex_albatross");
    expect(accounts[1].session?.windowMinutes).toBe(300);
    expect(accounts[1].weekly?.usedPercent).toBe(14);
  });

  test("keeps the freshest duplicate account snapshot", () => {
    const accounts = normalizeCodexLimits([
      sample[0],
      {
        ...sample[0],
        usage: {
          ...sample[0].usage,
          secondary: { ...sample[0].usage.secondary, usedPercent: 18 },
          updatedAt: "2026-08-09T20:55:00Z",
        },
        devices: ["macbook"],
      },
    ]);
    expect(accounts).toHaveLength(1);
    expect(accounts[0].weekly?.usedPercent).toBe(18);
    expect(accounts[0].devices).toEqual(["macbook", "studio"]);
  });

  test("renders only planning limits and clear onboarding", () => {
    const accounts = normalizeCodexLimits(sample);
    const html = renderLimitsHtml(accounts, {
      generatedAt: Date.parse("2026-08-09T20:55:00Z"),
      spendHref: "spend.html",
      historyHref: "history.html",
    });
    expect(html).toContain("5-hour window");
    expect(html).toContain("Weekly window");
    expect(html).toContain("86% left");
    expect(html).toContain("Connect another account");
    expect(html).toContain("spendwatch account add codex --name new-account");
    expect(html).toContain("spendwatch account add codex --name new-account --device-auth");
    expect(html).toContain("spendwatch account add codex --name new-account --api-key-env OPENAI_API_KEY");
    expect(html).toContain("spendwatch account add claude --name new-account");
    expect(html).toContain("ChatGPT OAuth");
    expect(html).toContain(".setup-item{min-width:0");
    expect(html).toContain(".command code{flex:1;min-width:0");
    expect(html).toContain("lokai-router check");
    // Closing the panel must drop #setup, or every reload reopens it.
    expect(html).toContain("if(!open&&location.hash==='#setup')history.replaceState(null,'',location.pathname+location.search)");
    expect(html).toContain("showSetup(!setup.classList.contains('open'))");
    expect(html).toContain('href="spend.html"');
    expect(html).toContain('href="history.html">History</a>');
    expect(html.indexOf("Spend detail")).toBeLessThan(html.indexOf(">History</a>"));
    expect(html).toContain("grid-template-columns:repeat(4,minmax(0,1fr))");
    expect(html).toContain("@media(max-width:720px){.shell");
    expect(html).toContain("@media(max-width:480px){.topbar{grid-template-columns:1fr auto}");
    expect(html).toContain('<details class="menu">');
    expect(html).toContain('id="refresh" title="Refresh" aria-label="Refresh"');
    expect(html).toContain("min-height:44px");
    expect(html).toContain('.limit-meta{color:var(--muted);font:11px/1.4 "Fragment Mono",monospace;justify-content:flex-end}');
    expect(html).toContain('.pace{margin-top:3px;color:var(--secondary,#aab3ba);font:11px/1.4 "Fragment Mono",monospace}');
    expect(html).toContain('class="pace-marker reserve" style="--pace-position:72%"');
    expect(html).toContain('class="pace-marker deficit" style="--pace-position:89%"');
    expect(html).toContain("--marker-color:var(--marker-good,#a8ffb9)");
    expect(html).toContain("box-shadow:0 0 0 1px var(--marker,#020304),0 0 7px var(--marker-color)");
    expect(html).toContain('aria-label="Expected pace: 89% left, 3% over"');
    expect(html).toContain("3% over pace");
    expect(html).not.toContain("Learned ·");
    expect(html).toContain("data-exhaust=");
    expect(html).not.toContain("data-devices=");
    expect(html).toContain("view sync 15s; collection is separate");
    expect((html.match(/<div class="limit-head"><span>5-hour window/g) ?? []).length).toBe(1);
    expect(html).not.toContain("Not active");
    expect(html).not.toContain("No current limit reported");
    expect(html).toContain("86% left");
    expect(html).not.toContain("Comfortable");
    expect(html).not.toContain("Know what you can");
    expect(html).not.toContain("account-number");
    expect(html).not.toContain("Current capacity");
    expect(html).not.toContain("2 accounts · 1 service");
    expect(html).toContain("<h2>Codex Primary</h2><span class=\"account-email\">personal@example.com</span>");
    expect(html).toContain("<h2>Codex Secondary</h2><span class=\"account-email\">work@example.com</span>");
    expect(html.indexOf("Codex Primary")).toBeLessThan(html.indexOf("Codex Secondary"));
    expect(html).toContain(".limits{display:grid;grid-template-columns:minmax(0,1fr)");
    expect(html).not.toContain("<h1>Capacity</h1>");
    expect(html).toContain('aria-label="Jump to account"');
    expect(html).toContain('tabindex="-1" aria-label="Codex Primary"');
    expect(html).toContain("data-account-key=");
    expect(html).toContain("patchNode(card,nextCard)");
    expect(html).not.toContain('<section class="utilization">');
    expect(html).toContain('<details class="capacity-plan');
    expect(html).toContain("target 90%");
    expect(html).toContain('data-utilization-key="codex:work@example.com"');
    expect(html).toContain("pts / day");
    expect(html).toContain("More capacity");
    expect(html).toContain("setInterval(()=>refreshValues(false),15000)");
    expect(html).toContain("Enable alerts");
    expect(html).toContain("navigator.serviceWorker.register('/sw.js'");
    expect(html).toContain('id="install" hidden>Install app</button>');
    expect(html).toContain("beforeinstallprompt");
    expect(html).toContain("appinstalled");
    expect(html).toContain("subscriptionRequest('/api/push/status',subscription)");
    expect(html).toContain("status.verified){alertButton.hidden=true");
    expect(html).toContain("if(result.testSent)alertButton.hidden=true");
    expect(html).toContain("Send one test alert to verify background delivery");
    expect(html).not.toContain("spendwatch.capacity-alert-state");
    expect(html).toContain("Math.floor(totalMinutes / 1440)");
    expect(html).toContain("compactDuration(abs)");
    expect(html).not.toContain("hours<48");
    expect(html).not.toContain("card.innerHTML=nextCard.innerHTML");
    expect(html).not.toContain('http-equiv="refresh"');
    expect(html).not.toContain("location.reload()");
    expect(html).not.toContain("token cost");
    expect(html).not.toContain("Best now");
    expect(html).toContain("Run-out forecast loading");
    expect(html).not.toContain("session quota");
  });

  test("renders neutral labels for unavailable Capacity times", () => {
    const now = Date.parse("2026-08-09T20:52:00Z");
    const html = renderLimitsHtml([], { generatedAt: now });
    const script = html.match(/<script>\n(const compactDuration=[\s\S]*?)<\/script>/)![1];
    const reset = { dataset: { reset: "" }, textContent: "" };
    const exhaust = { dataset: { exhaust: "invalid" }, textContent: "" };
    const validReset = { dataset: { reset: "2026-08-09T22:02:00Z" }, textContent: "" };
    const validExhaust = { dataset: { exhaust: "2026-08-09T21:19:00Z" }, textContent: "" };
    const generated = { dataset: { generated: "invalid" }, textContent: "" };
    const sourceCases = [
      { raw: "live", last: "invalid", status: "offline", label: "offline" },
      { raw: "stale", last: "2026-08-09T20:53:00Z", status: "offline", label: "offline" },
      { raw: "snapshot", last: undefined, status: "snapshot", label: "snapshot · on demand" },
      { raw: "live", last: "2026-08-09T20:48:00Z", status: "live", label: "live" },
      { raw: "live", last: "2026-08-09T20:47:00Z", status: "stale", label: "stale 5m" },
      { raw: "snapshot", last: "2026-08-09T20:48:00Z", status: "snapshot", label: "snapshot · on demand 4m" },
    ].map(({ raw, last, status, label }) => {
      const classes = new Set(["source", raw]);
      const classList = {
        remove: (...names: string[]) => names.forEach(name => classes.delete(name)),
        add: (name: string) => classes.add(name),
      };
      const node = { dataset: { sourceStatus: raw, sourceLast: last }, textContent: "", closest: () => ({ classList }) };
      return { node, classes, status, label };
    });
    const nodes = new Map<string, Array<{ textContent: string }>>([
      ["[data-reset]", [reset, validReset]],
      ["[data-exhaust]", [exhaust, validExhaust]],
      ["[data-source-status]", sourceCases.map(({ node }) => node)],
    ]);
    const shellNode = { addEventListener() {}, querySelectorAll: () => [], children: [], options: [], value: "test" };

    runInNewContext(script, {
      Date: { now: () => now, parse: Date.parse },
      navigator: {},
      window: {},
      location: { hash: "" },
      addEventListener() {},
      setInterval() {},
      document: {
        addEventListener() {},
        querySelector: (selector: string) => selector === "#generated" ? generated : shellNode,
        querySelectorAll: (selector: string) => nodes.get(selector) ?? [],
      },
    });

    expect(reset.textContent).toBe("Reset unavailable");
    expect(exhaust.textContent).toBe("Forecast unavailable");
    expect(validReset.textContent).toBe("Resets in 1h 10m");
    expect(validExhaust.textContent).toBe("Runs out in 27m");
    expect(generated.textContent).toBe("Update unavailable · view sync 15s; collection is separate");
    for (const { node, classes, status, label } of sourceCases) {
      expect(node.textContent).toBe(label);
      expect([...classes]).toEqual(["source", status]);
    }
  });

  test("shows source freshness without a recommendation rail", () => {
    const now = Date.parse("2026-08-09T20:52:00Z");
    const accounts = normalizeCodexLimits(sample);
    const sources = normalizeSourceHealth([
      { kind: "source-health", device: "studio", status: "live", checkedAt: "2026-08-09T20:52:00Z", lastSuccessAt: "2026-08-09T20:52:00Z" },
      { kind: "source-health", device: "macbook", status: "offline", checkedAt: "2026-08-09T20:52:00Z", lastSuccessAt: "2026-08-09T20:43:00Z" },
    ]);
    const recommendation = recommendAccount(accounts, sources, now);
    expect(recommendation?.account).toBe("work@example.com");
    const html = renderLimitsHtml(accounts, { generatedAt: now, sources });
    expect(html).not.toContain("Best now");
    expect(html).not.toContain("No fresh recommendation");
    expect(html).not.toContain('class="sources"');
    expect(html).not.toContain('<section class="planning">');
  });

  test("renders old manual snapshots neutrally and never uses them for recommendations", () => {
    const now = Date.parse("2026-08-09T20:52:00Z");
    const accounts = normalizeCodexLimits([sample[0]]);
    const sources = normalizeSourceHealth([{
      kind: "source-health",
      device: "studio",
      status: "snapshot",
      checkedAt: "2026-08-07T20:52:00Z",
      lastSuccessAt: "2026-08-07T20:52:00Z",
      detail: "Snapshot captured on demand",
    }]);

    expect(recommendAccount(accounts, sources, now)).toBeUndefined();
    const html = renderLimitsHtml(accounts, { generatedAt: now, sources });
    expect(html).not.toContain('class="source snapshot"');
    expect(html).toContain("raw==='snapshot'?'snapshot'");
    expect(html).toContain(".source.snapshot i{background:var(--subtle,#6f7a83)}");
  });

  test("ages automatic source health out of recommendations while preserving quota freshness rules", () => {
    const checkedAt = "2026-08-09T20:52:00Z";
    const now = Date.parse("2026-08-09T20:57:01Z");
    const accounts = normalizeCodexLimits([{
      ...sample[0],
      usage: { ...sample[0].usage, updatedAt: checkedAt },
    }]);
    const sources = normalizeSourceHealth([{
      kind: "source-health",
      device: "studio",
      status: "live",
      checkedAt,
      lastSuccessAt: checkedAt,
    }]);

    expect(recommendAccount(accounts, sources, now)).toBeUndefined();
    const html = renderLimitsHtml(accounts, { generatedAt: now, sources });
    expect(html).not.toContain('data-source-status="live"');
    expect(html).toContain("elapsed<=240000?'live'");
    expect(html).toContain("elapsed<=300000?'stale'");
  });

  test("allows only the bounded provider-to-dashboard delivery margin", () => {
    const now = Date.parse("2026-08-09T20:52:00Z");
    const source = normalizeSourceHealth([{
      kind: "source-health",
      device: "studio",
      status: "live",
      checkedAt: "2026-08-09T20:52:00Z",
      lastSuccessAt: "2026-08-09T20:52:00Z",
    }]);
    const at = (updatedAt: string, weeklyReset = "2026-08-15T20:29:49Z") => normalizeCodexLimits([{
      ...sample[0],
      usage: {
        ...sample[0].usage,
        updatedAt,
        secondary: { ...sample[0].usage.secondary, resetsAt: weeklyReset },
      },
    }]);

    expect(recommendAccount(at("2026-08-09T20:46:00Z"), source, now)?.account).toBe("work@example.com");
    expect(recommendAccount(at("2026-08-09T20:44:59Z"), source, now)).toBeUndefined();
    expect(recommendAccount(at("2026-08-09T20:46:00Z", "2026-08-09T20:51:00Z"), source, now)).toBeUndefined();
  });

  test("shows provider-aware sign-in links only for authentication-required sources", () => {
    const html = renderLimitsHtml(normalizeCodexLimits(sample), {
      generatedAt: Date.parse("2026-08-09T20:52:00Z"),
      authentication: [
        { provider: "codex", device: "studio", profile: "work" },
        { provider: "claude", device: "macbook", account: "claude@example.com", profile: "default" },
      ],
    });
    expect(html).toContain("Authentication required");
    expect(html).toContain("Sign in with ChatGPT");
    expect(html).toContain("Sign in with Claude");
    expect(html).toContain('data-auth-profile="work"');
  });

  test("falls back to live linear pace when a provider has no learned forecast", () => {
    const prediction = predictWindow({
      usedPercent: 40,
      windowMinutes: 300,
      resetsAt: "2026-08-10T05:00:00Z",
    }, Date.parse("2026-08-10T02:00:00Z"));
    expect(prediction?.source).toBe("linear");
    expect(Math.round(prediction?.expectedUsedPercent ?? 0)).toBe(40);
    expect(prediction?.willLastToReset).toBe(true);
  });

  test("keeps a visible green marker when Codex is on pace", () => {
    const html = renderLimitsHtml([{
      provider: "codex",
      email: "steady@example.com",
      plan: "Pro",
      devices: ["studio"],
      updatedAt: "2026-08-11T16:59:00Z",
      weekly: {
        usedPercent: 8,
        resetsAt: "2026-08-17T00:00:00Z",
        windowMinutes: 10080,
        prediction: {
          deltaPercent: 1,
          expectedUsedPercent: 9,
          willLastToReset: true,
          source: "reported",
        },
      },
    }], { generatedAt: Date.parse("2026-08-11T17:00:00Z") });
    expect(html).toContain('class="pace-marker steady" style="--pace-position:91%"');
    expect(html).toContain('aria-label="Expected pace: 91% left, on pace"');
  });

  test("shows Claude pace immediately after a weekly reset", () => {
    const html = renderLimitsHtml([{
      provider: "claude",
      email: "fresh@example.com",
      plan: "Max",
      devices: ["macbook"],
      updatedAt: "2026-08-12T11:59:00Z",
      weekly: {
        usedPercent: 1,
        resetsAt: "2026-08-19T10:00:00Z",
        windowMinutes: 10080,
      },
    }], { generatedAt: Date.parse("2026-08-12T12:00:00Z") });
    expect(html).toContain('class="pace-marker steady"');
    expect(html).toContain('aria-label="Expected pace: 99% left, on pace"');
    expect(html).toContain("On pace");
    expect(html).toContain("Lasts until reset");
    expect(html).toContain('title="From the average pace this cycle"');
  });

  test("forecasts run-out from the recent burn rate when it exists", () => {
    const html = renderLimitsHtml([{
      provider: "codex",
      email: "secondary@example.com",
      plan: "Pro",
      devices: ["macbook", "studio"],
      updatedAt: "2026-08-18T11:59:00Z",
      weekly: {
        usedPercent: 99,
        resetsAt: "2026-08-20T00:00:00Z",
        windowMinutes: 10080,
        burn: {
          ratePerHour: 2.2,
          sustainableRatePerHour: 0.0278,
          budgetMultiple: 79,
          lookbackMinutes: 360,
          sampleCount: 12,
          lastsToReset: false,
          runsOutAt: "2026-08-18T12:27:00.000Z",
          earlyByMinutes: 2133,
        },
      },
    }], { generatedAt: Date.parse("2026-08-18T12:00:00Z") });
    expect(html).toContain('<div class="pace"><span>20% over pace</span><strong title="From the last 360 minutes of use"><span class="exhaust" data-exhaust="2026-08-18T12:27:00.000Z">');
    expect((html.match(/class="exhaust"/g) ?? []).length).toBe(1);
  });

  test("keeps the cycle-average pace when burn has no reading yet", () => {
    const html = renderLimitsHtml([{
      provider: "codex",
      email: "quiet@example.com",
      plan: "Pro",
      devices: ["studio"],
      updatedAt: "2026-08-18T11:59:00Z",
      weekly: {
        usedPercent: 10,
        resetsAt: "2026-08-20T00:00:00Z",
        windowMinutes: 10080,
      },
    }], { generatedAt: Date.parse("2026-08-18T12:00:00Z") });
    expect(html).toContain("69% under pace");
    expect(html).toContain('title="From the average pace this cycle">Lasts until reset</strong>');
  });

  test("forecasts run-out from the cycle average when there is no burn reading", () => {
    const html = renderLimitsHtml([{
      provider: "claude",
      email: "busy@example.com",
      plan: "Max",
      devices: ["studio"],
      updatedAt: "2026-08-18T11:59:00Z",
      weekly: { usedPercent: 80, resetsAt: "2026-08-20T00:00:00Z", windowMinutes: 10080 },
    }], { generatedAt: Date.parse("2026-08-18T12:00:00Z") });
    expect(html).toContain('title="From the average pace this cycle"><span class="exhaust" data-exhaust="');
    expect(html).not.toContain("Lasts until reset");
  });

  test("treats an idle recent burn rate as lasting until reset", () => {
    const html = renderLimitsHtml([{
      provider: "codex",
      email: "idle@example.com",
      plan: "Pro",
      devices: ["studio"],
      updatedAt: "2026-08-18T11:59:00Z",
      weekly: {
        usedPercent: 80, resetsAt: "2026-08-20T00:00:00Z", windowMinutes: 10080,
        burn: { ratePerHour: 0, sustainableRatePerHour: 0.5, lookbackMinutes: 360, sampleCount: 8, lastsToReset: false },
      },
    }], { generatedAt: Date.parse("2026-08-18T12:00:00Z") });
    expect(html).toContain('title="From the last 360 minutes of use">Lasts until reset</strong>');
    expect(html).not.toContain("data-exhaust=");
  });

  test("marks an exhausted window as ran out", () => {
    const accounts = normalizeCodexLimits({
      provider: "claude",
      account: "claude@example.com",
      usage: {
        accountEmail: "claude@example.com",
        loginMethod: "max",
        primary: {
          usedPercent: 100,
          windowMinutes: 300,
          resetsAt: "2026-08-10T05:00:00Z",
        },
        updatedAt: "2026-08-10T02:00:00Z",
      },
    });
    const html = renderLimitsHtml(accounts, { generatedAt: Date.parse("2026-08-10T02:00:00Z") });
    const card = html.slice(html.indexOf('data-account-key="claude:claude@example.com"'));
    const claudeCard = card.slice(0, card.indexOf("</article>"));
    expect(claudeCard).toContain("0% left");
    expect(claudeCard).toContain(">Ran out</strong>");
    expect(claudeCard).not.toContain("data-exhaust=");
  });

  test("never renders an unrefreshed sample as live capacity", () => {
    const accounts = normalizeCodexLimits({
      provider: "claude",
      account: "claude@example.com",
      usage: {
        accountEmail: "claude@example.com",
        loginMethod: "max",
        primary: { usedPercent: 14, windowMinutes: 300, resetsAt: "2026-08-16T18:00:00Z" },
        secondary: { usedPercent: 41, windowMinutes: 10080, resetsAt: "2026-08-19T10:00:00Z" },
        updatedAt: "2026-08-16T15:00:00Z",
      },
      devices: ["studio"],
    });
    const nowMs = Date.parse("2026-08-18T15:30:00Z");
    const html = renderLimitsHtml(accounts, { generatedAt: nowMs });
    expect(html).not.toContain("<strong>86% left</strong>");
    expect(html).not.toContain("<strong>59% left</strong>");
    expect(html).toContain("Reading is not current");
    expect(html).toContain("<strong>Cycle ended</strong>");
    expect(html).toContain("<strong>Not current</strong>");
    expect(html).toContain("Last read 86% left");
    expect(html).toContain("Window already reset; awaiting a fresh read");
    expect(html).toContain("Collector has not refreshed this account");
    expect(html).not.toContain("under pace");
    expect(renderLimitsText(accounts, nowMs)).toContain(
      "Claude · claude@example.com\t5h cycle ended (last 86% left)\tweekly not current (last 59% left)",
    );
  });

  test("old quota readings with unusable lengths are shown as last read", () => {
    const nowMs = Date.parse("2026-10-20T12:00:00Z");
    const updatedAt = "2026-10-20T11:54:00Z";
    const resetsAt = "2026-10-20T16:00:00Z";
    const codex: CodexLimitAccount = {
      provider: "codex",
      email: "codex@example.com",
      plan: "pro",
      devices: [],
      updatedAt,
      session: { usedPercent: 23, windowMinutes: 300, resetsAt },
      weekly: { usedPercent: 14, windowMinutes: NaN, resetsAt },
    };
    const pro: GeminiQuotaRow = {
      label: "Gemini Pro", family: "pro", models: ["gemini-3-pro"],
      usedPercent: 41, windowMinutes: Infinity, resetsAt,
    };
    const flash: GeminiQuotaRow = {
      label: "Gemini Flash", family: "flash", models: ["gemini-3-flash"],
      usedPercent: 10, windowMinutes: 300, resetsAt,
    };
    const gemini: CodexLimitAccount = {
      provider: "gemini", email: "gemini@example.com", plan: "Google AI Ultra", devices: [], updatedAt,
      gemini: { rows: [pro, flash], headline: pro, primary: null, secondary: null, tertiary: null },
    };

    const html = renderLimitsHtml([codex, gemini], { generatedAt: nowMs, nowMs });
    const sections = html.match(/<section class="limit [\s\S]*?<\/section>/g) ?? [];
    const session = sections.find((section) => section.includes("<span>5-hour window</span>"));
    expect(session).toContain("<strong>77% left</strong>");
    expect(session).toContain('class="pace-marker ');
    expect(session).toContain('class="pace"');
    for (const [label, left] of [["Weekly window", 86], ["Gemini Pro", 59]]) {
      const section = sections.find((item) => item.includes(`<span>${label}</span>`));
      expect(section).toContain("<strong>Not current</strong>");
      expect(section).toContain(`Last read ${left}% left`);
      expect(section).not.toContain(`<strong>${left}% left</strong>`);
      expect(section).not.toContain('role="progressbar"');
      expect(section).not.toContain('class="pace-marker ');
      expect(section).not.toContain('class="pace"');
    }
    expect(html).toContain('data-freshness="stale" title="gemini-3-pro"><span>Gemini Pro</span><strong>59% left · last read</strong>');
    expect(html).toContain('data-freshness="live" title="gemini-3-flash"><span>Gemini Flash</span><strong>90% left</strong>');
    expect(renderLimitsText([codex], nowMs)).toBe(
      "Codex · codex@example.com\t5h 77% left\tweekly not current (last 86% left)\n",
    );
  });

  test("renders a compact terminal summary", () => {
    const text = renderLimitsText(normalizeCodexLimits(sample), Date.parse("2026-08-09T20:55:00Z"));
    expect(text).toContain("Codex · work@example.com\t5h 77% left\tweekly 86% left");
    expect(text).toContain("Codex · personal@example.com\t5h not active\tweekly 40% left");
  });

  test("labels an invalid terminal run-out forecast as unavailable", () => {
    const now = Date.parse("2026-08-18T12:00:00Z");
    const summary = (runsOutAt?: string) => renderLimitsText([{
      provider: "codex",
      email: "secondary@example.com",
      plan: "Pro",
      devices: [],
      updatedAt: "2026-08-18T11:59:00Z",
      weekly: {
        usedPercent: 65,
        resetsAt: "2026-08-20T00:00:00Z",
        windowMinutes: 10080,
        burn: {
          ratePerHour: 2.2,
          sustainableRatePerHour: 0.5,
          lookbackMinutes: 360,
          sampleCount: 12,
          lastsToReset: false,
          runsOutAt,
        },
      },
    }], now);

    expect(summary()).toContain("weekly 35% left (2.2%/h vs safe 0.5%/h, forecast unavailable)");
    expect(summary("invalid")).toContain("weekly 35% left (2.2%/h vs safe 0.5%/h, forecast unavailable)");
    expect(summary("2026-08-18T14:10:00Z")).toContain("weekly 35% left (2.2%/h vs safe 0.5%/h, out in 2h 10m)");
  });

  test("renders purchased, promotional, and paid credit lines on capacity cards", () => {
    const now = Date.parse("2026-08-09T20:55:00Z");
    const accounts = normalizeCodexLimits([
      {
        provider: "codex",
        account: "credits@example.com",
        usage: {
          accountEmail: "credits@example.com",
          loginMethod: "pro",
          primary: { usedPercent: 23, windowMinutes: 300 },
          updatedAt: "2026-08-09T20:49:38Z",
          credits: { balance: "123", unlimited: false },
        },
      },
      {
        provider: "codex",
        account: "unlimited@example.com",
        usage: {
          accountEmail: "unlimited@example.com",
          loginMethod: "pro",
          primary: { usedPercent: 23, windowMinutes: 300 },
          updatedAt: "2026-08-09T20:49:38Z",
          credits: { balance: "0", unlimited: true },
        },
      },
      {
        provider: "claude",
        account: "claude@example.com",
        usage: {
          accountEmail: "claude@example.com",
          loginMethod: "max",
          primary: { usedPercent: 23, windowMinutes: 300 },
          updatedAt: "2026-08-09T20:49:38Z",
          cloudCredits: { limitUsd: 300, remainingUsd: 215, expiresAt: "2026-09-01T00:00:00.000Z" },
          extraUsage: { usedAmount: 12.34, limitAmount: 50, currency: "USD" },
        },
      },
    ]);
    const html = renderLimitsHtml(accounts, { generatedAt: now });
    const text = renderLimitsText(accounts, now);

    expect(html).toContain(">123 credits</span>");
    expect(html).toContain(">Unlimited credits</span>");
    expect(html).toContain(">$215.00 cloud credits</span>");
    expect(html).not.toContain("$215.00 cloud credits (expires");
    expect(html).toContain('title="Promotional cloud credits, expires 2026-09-01"');
    expect(html).toContain(">$12.34 / $50.00 extra usage</span>");
    expect(text).toContain("\t$215.00 cloud credits");
    expect(text).toContain("\t$12.34 / $50.00 extra usage");
    expect(text).toContain("\tunlimited credits");
  });

  test("shows an exhausted Claude allowance with its last known figures instead of hiding it", () => {
    const now = Date.parse("2026-11-24T21:00:00Z");
    const claude = (extra: object) => normalizeCodexLimits([{
      provider: "claude",
      account: "team@example.com",
      usage: { accountEmail: "team@example.com", loginMethod: "team", primary: { usedPercent: 100, windowMinutes: 300 }, updatedAt: "2026-11-24T20:59:00Z", ...extra },
    }]);
    const known = { observedAt: "2026-11-24T10:00:00.000Z", extraUsage: { usedAmount: 1500, limitAmount: 1500, currency: "USD" } };

    const withFigures = claude({ creditsExhausted: true, lastKnownCredits: known });
    expect(renderLimitsText(withFigures, now)).toContain("\tExtra usage exhausted: $1,500.00 / $1,500.00 used, last seen 2026-11-24");
    expect(renderLimitsHtml(withFigures, { generatedAt: now })).toContain(">Extra usage exhausted: $1,500.00 / $1,500.00 used, last seen 2026-11-24</span>");

    // No figure was ever recorded: say it is exhausted without inventing an amount.
    expect(renderLimitsText(claude({ creditsExhausted: true }), now)).toContain("\tCredits exhausted");

    // Kept figures are only shown while the provider reports the allowance spent, and live figures always win.
    expect(renderLimitsText(claude({ lastKnownCredits: known }), now)).not.toContain("exhausted");
    const live = claude({ creditsExhausted: true, lastKnownCredits: known, extraUsage: { usedAmount: 3, limitAmount: 50, currency: "USD" } });
    expect(renderLimitsText(live, now)).toContain("\t$3.00 / $50.00 extra usage");
    expect(renderLimitsText(live, now)).not.toContain("exhausted");
  });

  test("hides expired or locked promotional cloud credits", () => {
    const now = Date.parse("2026-08-09T20:55:00Z");
    const accounts = normalizeCodexLimits([
      {
        provider: "claude",
        account: "expired@example.com",
        usage: {
          accountEmail: "expired@example.com",
          loginMethod: "max",
          primary: { usedPercent: 23, windowMinutes: 300 },
          updatedAt: "2026-08-09T20:49:38Z",
          cloudCredits: { limitUsd: 300, remainingUsd: 215, expiresAt: "2026-08-09T20:55:00.000Z" },
        },
      },
      {
        provider: "claude",
        account: "locked@example.com",
        usage: {
          accountEmail: "locked@example.com",
          loginMethod: "max",
          primary: { usedPercent: 23, windowMinutes: 300 },
          updatedAt: "2026-08-09T20:49:38Z",
          cloudCredits: { limitUsd: 300, remainingUsd: 215, locked: true },
        },
      },
    ]);
    const html = renderLimitsHtml(accounts, { generatedAt: now });

    expect(html).not.toContain("$215.00 cloud credits");
  });

  test("drops malformed Claude credit blocks while retaining quota windows", () => {
    const accounts = normalizeCodexLimits([
      {
        provider: "claude",
        account: "zero-limit@example.com",
        usage: {
          accountEmail: "zero-limit@example.com",
          loginMethod: "max",
          primary: { usedPercent: 23, windowMinutes: 300 },
          cloudCredits: { limitUsd: 0, remainingUsd: 0 },
        },
      },
      {
        provider: "claude",
        account: "invalid-shape@example.com",
        usage: {
          accountEmail: "invalid-shape@example.com",
          loginMethod: "max",
          primary: { usedPercent: 23, windowMinutes: 300 },
          cloudCredits: { limitUsd: 300, remainingUsd: 215, expiresAt: "not-a-date" },
          extraUsage: { usedAmount: 12.34, limitAmount: 50, currency: "US" },
        },
      },
    ]);
    const zeroLimit = accounts.find((account) => account.email === "zero-limit@example.com");
    const invalidShape = accounts.find((account) => account.email === "invalid-shape@example.com");

    expect(zeroLimit?.session).toMatchObject({ usedPercent: 23, windowMinutes: 300 });
    expect(zeroLimit?.cloudCredits).toBeUndefined();
    expect(invalidShape?.session).toMatchObject({ usedPercent: 23, windowMinutes: 300 });
    expect(invalidShape?.cloudCredits).toEqual({ limitUsd: 300, remainingUsd: 215 });
    expect(invalidShape?.extraUsage).toBeUndefined();
  });

  test("renders Claude and Lokai with provider-specific capacity", () => {
    const accounts = normalizeCodexLimits([
      {
        provider: "claude",
        account: "claude@example.com",
        usage: {
          accountEmail: "claude@example.com",
          loginMethod: "max",
          primary: { usedPercent: 0, windowMinutes: 300 },
          secondary: { usedPercent: 100, windowMinutes: 10080 },
          updatedAt: "2026-08-09T21:00:00Z",
        },
      },
      {
        provider: "lokai",
        account: "Kimi K3 Cloud",
        usage: {
          accountEmail: "Kimi K3 Cloud",
          accountOrganization: "kimi-k3:cloud",
          loginMethod: "Moonshot API",
          updatedAt: "2026-08-09T21:00:00Z",
        },
        route: {
          ready: true,
          detail: "LiteLLM · 1M context",
          available: true,
          balances: [{ currency: "USD", total: 7.80625, granted: 2.80625, toppedUp: 5 }],
        },
      },
      {
        provider: "lokai",
        account: "DeepSeek V4 Flash",
        usage: {
          accountEmail: "DeepSeek V4 Flash",
          accountOrganization: "deepseek-v4-flash:cloud",
          loginMethod: "DeepSeek API",
          updatedAt: "2026-08-09T21:00:00Z",
        },
        route: {
          ready: true,
          detail: "LiteLLM · 1M context",
          available: true,
          balances: [{ currency: "USD", total: 4.6, granted: 0, toppedUp: 4.6 }],
        },
      },
    ]);
    const html = renderLimitsHtml(accounts, { generatedAt: Date.parse("2026-08-09T21:00:00Z") });
    expect(html).toContain("Claude");
    expect(html).toContain("100% left");
    expect(html).toContain("Lokai");
    expect(html).toContain("Kimi K3 Cloud");
    expect(html).toContain("$7.81 left");
    expect(html).toContain("DeepSeek V4 Flash");
    expect(html).toContain("API balance");
    expect(html).toContain("$4.60 left");
    expect(html).toContain("LiteLLM · 1M context");
    expect(html).not.toContain("Cloud route");
    expect(renderLimitsText(accounts)).toContain("$4.60 left");
    expect(html.indexOf("DeepSeek V4 Flash")).toBeLessThan(html.indexOf("Kimi K3 Cloud"));
    expect(html).not.toContain("Ollama Cloud");
    expect(html).not.toContain("Premium interactions");
    expect(html).not.toContain("Unlimited");
    expect(html).not.toContain("5-hour session");
    expect(html).not.toContain("DeepSeek V4 Flash\t5h not active");
  });

  test("drops stored Grok readings left by older collectors", () => {
    const accounts = normalizeCodexLimits([{
      provider: "grok",
      account: "grok@example.com",
      usage: { accountEmail: "grok@example.com", updatedAt: "2026-08-18T21:00:00Z" },
      spend: { recentUsd: 0, recentTokens: 0, recentHours: 24, monthUsd: 0, monthTokens: 0, monthDays: 30 },
    }]);
    expect(accounts).toEqual([]);
  });

  test("drops stored Copilot readings left by older collectors", () => {
    const accounts = normalizeCodexLimits([{
      provider: "copilot",
      account: "dev (Business)",
      usage: { accountEmail: "dev (Business)", loginMethod: "business", updatedAt: "2026-08-09T21:00:00Z" },
      copilot: { premiumCreditsUsed: 3540, overagePermitted: true, resetsAt: "2026-09-01T00:00:00Z" },
    }]);
    expect(accounts).toEqual([]);
    expect(renderLimitsHtml(accounts, { generatedAt: Date.parse("2026-08-09T21:00:00Z") })).not.toContain("Copilot");
  });

  test("never calls a reachable API route unlimited when balance is missing", () => {
    const accounts = normalizeCodexLimits({
      provider: "lokai",
      account: "DeepSeek V4 Flash",
      usage: {
        accountEmail: "DeepSeek V4 Flash",
        loginMethod: "DeepSeek API",
        updatedAt: "2026-08-09T21:00:00Z",
      },
      route: { ready: true, detail: "LiteLLM · 1M context" },
    });
    const html = renderLimitsHtml(accounts, { generatedAt: Date.parse("2026-08-09T21:00:00Z") });
    expect(html).toContain("Balance unavailable");
    expect(html).not.toContain("Unlimited");
  });
});

describe("free codex accounts", () => {
  const freeAccount = {
    account: "spare@example.com",
    provider: "codex",
    usage: {
      accountEmail: "spare@example.com",
      loginMethod: "free",
      primary: { usedPercent: 1, windowMinutes: 43200, resetsAt: "2026-09-17T00:00:00Z" },
      updatedAt: "2026-08-18T20:00:00Z",
    },
  };
  const paidAccount = {
    account: "work@example.com",
    provider: "codex",
    usage: {
      accountEmail: "work@example.com",
      loginMethod: "pro",
      primary: { usedPercent: 40, windowMinutes: 10080, resetsAt: "2026-08-20T00:00:00Z" },
      updatedAt: "2026-08-18T20:00:00Z",
    },
  };

  test("are dropped at render time, not only at collection", () => {
    // The collector merges every account it has ever seen, so a free account can
    // still reach the dashboard long after it stopped being collected.
    const accounts = normalizeCodexLimits([freeAccount, paidAccount]);
    expect(accounts.map((a) => a.email)).toEqual(["work@example.com"]);
  });

  test("come back when explicitly requested", () => {
    process.env.SPENDWATCH_INCLUDE_FREE = "1";
    try {
      const accounts = normalizeCodexLimits([freeAccount, paidAccount]);
      expect(accounts.map((a) => a.email).sort()).toEqual(["spare@example.com", "work@example.com"]);
    } finally {
      delete process.env.SPENDWATCH_INCLUDE_FREE;
    }
  });

  test("a free plan on another provider is left alone", () => {
    const accounts = normalizeCodexLimits([{ ...freeAccount, provider: "lokai" }]);
    expect(accounts.map((a) => a.email)).toEqual(["spare@example.com"]);
  });
});

describe("compact capacity cards", () => {
  test("keeps planning in its account card without repeating identity or capture age", () => {
    const accounts = normalizeCodexLimits(sample);
    const html = renderLimitsHtml(accounts, { generatedAt: Date.parse("2026-08-09T20:55:00Z") });
    const cards = html.match(/<article class="account-card[\s\S]*?<\/article>/g) ?? [];
    expect(cards).toHaveLength(accounts.length);
    for (const card of cards) {
      expect(card.match(/data-account-key=/g)).toHaveLength(1);
      expect(card.match(/data-utilization-key=/g)).toHaveLength(1);
      expect(card.match(/data-captured=/g)).toHaveLength(1);
      expect(card.match(/class="account-email"/g)).toHaveLength(1);
      expect(card).not.toContain('class="provider-label"');
      expect(card).not.toContain('class="capacity-plan" open');
    }
    expect(html).not.toContain('<section class="utilization">');
  });

  test("retains a distinct provider for custom labels and escapes names inside cards", () => {
    const html = renderLimitsHtml([{
      provider: "codex", name: '<Work & friends>', email: 'work@example.com',
      plan: "Pro", devices: [],
    }]);
    expect(html).toContain('<span class="provider-label">Codex</span><h2>&lt;Work &amp; friends&gt;</h2>');
  });

  test("quota windows sit side by side, and a card with three or more spans two columns", () => {
    const window = (usedPercent: number, windowMinutes: number) => ({ usedPercent, windowMinutes, resetsAt: "2026-11-20T00:00:00Z" });
    const html = renderLimitsHtml([
      { provider: "claude", name: "Both", email: "both@example.com", plan: "Max", devices: [], session: window(10, 300), weekly: window(20, 10080) },
      { provider: "codex", name: "Weekly", email: "weekly@example.com", plan: "Pro", devices: [], weekly: window(20, 10080) },
      { provider: "openrouter", name: "Router", email: "router@example.com", plan: "Pay as you go", devices: [], session: window(10, 300), weekly: window(20, 10080) },
    ], { generatedAt: Date.parse("2026-11-17T20:00:00Z") });
    const classes = [...html.matchAll(/<article class="account-card ([^"]+)"/g)].map((match) => match[1]);
    expect(classes).toEqual(["provider-claude split", "provider-codex", "provider-openrouter"]);
    expect(html).toContain(".account-card.wide{grid-column-end:span 2}");
  });
});

describe("Claude profiles name and order accounts", () => {
  const claude = (email: string, profile?: string) => ({
    account: email, provider: "claude",
    usage: { accountEmail: email, loginMethod: "max", ...(profile ? { profile } : {}),
      primary: { usedPercent: 10, windowMinutes: 300 }, secondary: { usedPercent: 20, windowMinutes: 10080 }, tertiary: null,
      updatedAt: "2026-11-17T20:00:00Z" },
  });

  test("a named profile is its label and primary, secondary, tertiary keep that order", () => {
    const accounts = normalizeCodexLimits([
      claude("work@example.com", "tertiary"), claude("personal@example.com", "secondary"), claude("owner@example.com", "primary"),
    ]).filter((account) => account.provider === "claude");
    expect(accounts.map((account) => [account.name, account.email])).toEqual([
      ["Claude Primary", "owner@example.com"], ["Claude Secondary", "personal@example.com"], ["Claude Tertiary", "work@example.com"],
    ]);
  });

  test("a named Codex profile is its label, not its position among the signed-in accounts", () => {
    const codex = (email: string, profile?: string) => ({ account: email, provider: "codex", usage: { accountEmail: email, loginMethod: "pro",
      ...(profile ? { profile } : {}), primary: { usedPercent: 1, windowMinutes: 300 }, secondary: null, tertiary: null, updatedAt: "2026-11-24T20:00:00Z" } });
    // Alphabetical email order puts the Business account between the other two; the profile names decide instead.
    const accounts = normalizeCodexLimits([
      codex("edihasaj@example.com", "secondary"), codex("edi@example.org", "tertiary"), codex("edi.hasaj@example.com", "primary"),
    ]);
    expect(accounts.map((account) => [account.name, account.email])).toEqual([
      ["Codex Primary", "edi.hasaj@example.com"], ["Codex Secondary", "edihasaj@example.com"], ["Codex Tertiary", "edi@example.org"],
    ]);
    // A collector with no profile for the account keeps the profile another collector reported.
    const merged = normalizeCodexLimits([codex("edi@example.org", "tertiary"), { ...codex("edi@example.org"), usage: { ...codex("edi@example.org").usage, updatedAt: "2026-11-24T21:00:00Z" } }]);
    expect(merged[0]!.profile).toBe("tertiary");
  });

  test("the tertiary Claude card comes after every other provider", () => {
    const codex = { account: "c@example.com", provider: "codex", usage: { accountEmail: "c@example.com", loginMethod: "pro",
      primary: { usedPercent: 1, windowMinutes: 300 }, secondary: null, tertiary: null, updatedAt: "2026-11-17T20:00:00Z" } };
    const order = normalizeCodexLimits([claude("work@example.com", "tertiary"), codex, claude("personal@example.com", "secondary"),
      claude("owner@example.com", "primary")]).map((account) => account.name);
    expect(order.slice(0, 2)).toEqual(["Claude Primary", "Claude Secondary"]);
    expect(order.at(-1)).toBe("Claude Tertiary");
    expect(order.indexOf("Codex")).toBeLessThan(order.indexOf("Claude Tertiary"));
  });

  test("cards run Claude, Codex, Gemini Primary, then the three spares", () => {
    const codex = (email: string, profile: string) => ({ account: email, provider: "codex", usage: { accountEmail: email, loginMethod: "pro",
      profile, primary: { usedPercent: 1, windowMinutes: 300 }, secondary: null, tertiary: null, updatedAt: "2026-11-17T20:00:00Z" } });
    const gemini = (email: string, profile: string) => ({ account: email, provider: "gemini", usage: { accountEmail: email, profile, loginMethod: "Google AI Ultra",
      primary: { usedPercent: 0, windowMinutes: 300 }, secondary: null, tertiary: null, updatedAt: "2026-11-17T20:00:00Z",
      buckets: [{ label: "Gemini models", family: "antigravity-gemini", models: ["gemini-3-flash"], usedPercent: 0, windowMinutes: 300,
        resetsAt: "2026-11-18T01:00:00Z" }] } });
    const accounts = normalizeCodexLimits([
      codex("t@example.com", "tertiary"), gemini("gs@example.com", "secondary"), gemini("gp@example.com", "primary"), claude("work@example.com", "tertiary"), codex("s@example.com", "secondary"),
      claude("personal@example.com", "secondary"), codex("p@example.com", "primary"), claude("owner@example.com", "primary"),
    ]);
    expect(accounts.map((account) => account.name)).toEqual([
      "Claude Primary", "Claude Secondary", "Codex Primary", "Codex Secondary", "Gemini Primary", "Claude Tertiary", "Codex Tertiary", "Gemini Secondary",
    ]);
  });

  test("the first spare card starts a new grid row", () => {
    const codex = (email: string, profile: string) => ({ account: email, provider: "codex", usage: { accountEmail: email, loginMethod: "pro",
      profile, primary: { usedPercent: 1, windowMinutes: 300 }, secondary: null, tertiary: null, updatedAt: "2026-11-17T20:00:00Z" } });
    const now = Date.parse("2026-11-17T20:01:00Z");
    const html = renderLimitsHtml(normalizeCodexLimits([
      codex("t@example.com", "tertiary"), claude("work@example.com", "tertiary"), codex("p@example.com", "primary"), claude("owner@example.com", "primary"),
    ]), { generatedAt: now, nowMs: now });
    const starts = [...html.matchAll(/<article class="account-card ([^"]+)" data-account-key="([^"]+)"/g)]
      .filter((match) => match[1]!.includes("row-start")).map((match) => match[2]);
    expect(starts).toEqual(["claude:work@example.com"]);
    expect(html).toContain(".account-card.row-start{grid-column-start:1}");
  });

  test("a newer snapshot without a profile keeps the profile another collector reported", () => {
    const older = claude("work@example.com", "tertiary");
    const newer = claude("work@example.com");
    newer.usage.updatedAt = "2026-11-17T21:00:00Z";
    const [account] = normalizeCodexLimits([older, newer]).filter((item) => item.provider === "claude");
    expect(account!.profile).toBe("tertiary");
  });

  test("snapshots without profiles keep the positional labels", () => {
    const accounts = normalizeCodexLimits([claude("b@example.com"), claude("a@example.com")]).filter((account) => account.provider === "claude");
    expect(accounts.map((account) => account.name)).toEqual(["Claude Primary", "Claude Secondary"]);
  });
});
