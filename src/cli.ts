#!/usr/bin/env bun
// spendwatch — across coding agents (Claude Code, Codex, …), find which tool
// calls and prompts spend the most tokens/$, so you know what to automate/fix.
import { writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import packageMetadata from "../package.json";
import { addAccount, type AccountAddOptions, type AccountProvider } from "./accounts";
import type { Report } from "./aggregate";
import {runTokenCommand} from "./token-summary";
import type { Period } from "./periods";
import { groupImported, newestPopulated, primaryPeriod, resolvePeriods } from "./report-window";
import { loadMonthlySpend, writeMonthlySpend } from "./spend-history";
import { loadArchivedReports } from "./spend-report-archive";
import {
  attachCaptureCoverage,
  loadCaptureGuards,
  type CaptureArtifactRef,
  type CaptureGuard,
} from "./report-coverage";
import { importCapacityHistory, loadCapacityHistory, writeCapacitySnapshot } from "./capacity-db";
import { runCapacityCommand } from "./capacity-cli";
import { loadCapacityDashboard } from "./capacity-dashboard";
import { exportCapacityHistory } from "./capacity-export";
import { currentCodexCapacity } from "./capacity-current";
import { currentClaudeCapacity } from "./claude-capacity";
import { writeQuotaSnapshot, type QuotaSnapshotProvider } from "./quota-snapshot";
import { attachBurnForecasts } from "./capacity-burn";
import { writeSnapshot } from "./db";
import { renderHistoryHtml } from "./history";
import { renderHtml } from "./html";
import { evaluateGuard, renderGuardResult, type GuardWindow } from "./guard";
import { renderLimitsHtml, renderLimitsText, type CapacityProvider } from "./limits";
import { attachSessionEquivalentForecasts } from "./session-equivalents";
import { serveDashboard, testBackgroundPush } from "./push-server";
import { renderBrief, renderOverview, renderReport } from "./render";
import { labelReports, loadReportEvidence, loadReports, type AccountGrouping } from "./reports";
import { settledAmong } from "./gateway-settle";
import { runRouteCommand } from "./route-cli";
import { runRunCommand } from "./run-cli";
import { runEvalCommand } from "./eval-cli";
import { build, pollWatched, reportsByPeriod, reportsFrom, watchPeriod } from "./build";
import { discover } from "./sources";
import { configuredCaptureDir, historyCoverageOptions, publishCaptures, captureRefsForReports } from "./capture-cli";
import { reportOperationalError } from "./telemetry";
import { handleCliFailure } from "./cli-failure";
import { jobFailureLine, quotaFailureLine, skippedRolloutsLine, stampLine } from "./job-log";
import { recordArchiveSuccess } from "./archive-outage-gate";
import { managedArchiveOpened } from "./database";
import { runAntigravityLoginCommand } from "./antigravity-login-cli";
import { runAntigravityStatusCommand } from "./antigravity-status-cli";

interface Args {
  cmd: "report" | "watch" | "limits" | "guard" | "server" | "push-test" | "capacity-history-export" | "capacity-current";
  days: number;
  daysExplicit: boolean;
  month?: string;
  months: number;
  project?: string;
  account?: string;
  accountGrouping: AccountGrouping;
  agents?: Set<string>;
  top: number;
  json: boolean;
  brief: boolean;
  html?: string; // output path when --html given
  open: boolean;
  sqlite?: string; // output db path when --sqlite given
  inputs: string[];
  label?: string;
  installationId?: string;
  interval: number;
  limitsHref?: string;
  spendHref?: string;
  historyHref?: string;
  historyHtml?: string;
  historyInputs: string[];
  guardWindow: GuardWindow;
  minimumRemaining: number;
  provider?: CapacityProvider;
  /** `--provider local`: refresh the Local Qwen card. */
  localCapacity?: boolean;
  failOpen: boolean;
  host: string;
  port: number;
  publicDir: string;
  vapidSubject: string;
}

function accountHelp(): string {
  return `spendwatch account add PROVIDER [options]

Connect an account on this trusted Mac using the provider's official login.

  spendwatch account add codex --name work
  spendwatch account add codex --name work --device-auth
  spendwatch account add codex --name api --api-key-env OPENAI_API_KEY
  spendwatch account add claude --name work

providers:
  codex      ChatGPT browser OAuth (default), device OAuth, or metered API key
  claude     Claude browser OAuth in an isolated config directory

options:
  --name NAME       isolated profile name (required for Codex and Claude)
  --device-auth     use Codex device OAuth instead of local browser callback
  --api-key-env VAR read a Codex API key from VAR and pass it over stdin

Credentials remain in the provider's local credential files. Spendwatch never
copies OAuth tokens into its dashboard or database.`;
}

function parseAccountArgs(argv: string[]): AccountAddOptions | undefined {
  if (argv[0] !== "account") return undefined;
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(accountHelp());
    process.exit(0);
  }
  if (argv[1] !== "add") throw new Error("usage: spendwatch account add PROVIDER [options]");
  const provider = argv[2] as AccountProvider | undefined;
  if (provider !== "codex" && provider !== "claude") {
    throw new Error("provider must be codex or claude");
  }
  const options: AccountAddOptions = { provider };
  const rest = argv.slice(3);
  while (rest.length) {
    const arg = rest.shift()!;
    if (arg === "--name") options.name = rest.shift();
    else if (arg === "--device-auth") options.deviceAuth = true;
    else if (arg === "--api-key-env") options.apiKeyEnv = rest.shift();
    else throw new Error(`unknown account option: ${arg}`);
  }
  return options;
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    cmd: "report",
    days: 30,
    daysExplicit: false,
    months: 1,
    accountGrouping: "service",
    top: 12,
    json: false,
    brief: false,
    open: false,
    inputs: [],
    historyInputs: [],
    interval: 2000,
    guardWindow: "weekly",
    minimumRemaining: 10,
    failOpen: false,
    host: "127.0.0.1",
    port: 8899,
    publicDir: ".",
    vapidSubject: "mailto:admin@localhost",
  };
  const rest = [...argv];
  while (rest.length) {
    const x = rest.shift()!;
    if (x === "report" || x === "watch" || x === "limits" || x === "guard" || x === "server" || x === "push-test" || x === "capacity-history-export" || x === "capacity-current") a.cmd = x;
    else if (x === "--days") { a.days = Number(rest.shift()); a.daysExplicit = true; }
    else if (x === "--month") a.month = rest.shift();
    else if (x === "--months") a.months = Number(rest.shift());
    else if (x === "--project") a.project = rest.shift();
    else if (x === "--agent" || x === "--source") a.agents = new Set((rest.shift() ?? "").split(",").map((s) => s.trim()).filter(Boolean));
    else if (x === "--account") a.account = rest.shift();
    else if (x === "--account-group") {
      const grouping = rest.shift();
      if (grouping !== "service" && grouping !== "email") {
        throw new Error("--account-group must be service or email");
      }
      a.accountGrouping = grouping;
    }
    else if (x === "--top") a.top = Number(rest.shift());
    else if (x === "--json") a.json = true;
    else if (x === "--brief") a.brief = true;
    else if (x === "--html") a.html = rest[0] && !rest[0].startsWith("-") ? rest.shift()! : "spendwatch-report.html";
    else if (x === "--open") a.open = true;
    else if (x === "--sqlite" || x === "--db") a.sqlite = rest[0] && !rest[0].startsWith("-") ? rest.shift()! : "spendwatch.db";
    else if (x === "--input") a.inputs.push(...(rest.shift() ?? "").split(",").filter(Boolean));
    else if (x === "--label" || x === "--machine") a.label = rest.shift();
    else if (x === "--installation-id") {
      a.installationId = rest.shift();
      if (!a.installationId?.trim()) throw new Error("--installation-id requires a non-empty ID");
    }
    else if (x === "--interval") a.interval = Number(rest.shift());
    else if (x === "--limits-href") a.limitsHref = rest.shift();
    else if (x === "--spend-href") a.spendHref = rest.shift();
    else if (x === "--history-href") a.historyHref = rest.shift();
    else if (x === "--history-html") a.historyHtml = rest.shift();
    else if (x === "--history-input") a.historyInputs.push(...(rest.shift() ?? "").split(",").filter(Boolean));
    else if (x === "--window") {
      const window = rest.shift();
      if (window !== "session" && window !== "weekly") throw new Error("--window must be session or weekly");
      a.guardWindow = window;
    }
    else if (x === "--min-remaining") a.minimumRemaining = Number(rest.shift());
    else if (x === "--provider") {
      const provider = rest.shift();
      if (provider === "local") a.localCapacity = true;
      else {
        if (provider !== "codex" && provider !== "claude" && provider !== "gemini"
          && provider !== "lokai"
          && provider !== "openrouter" && provider !== "qwen") throw new Error("--provider must be codex, claude, gemini, openrouter, lokai, qwen, or local");
        a.provider = provider;
      }
    }
    else if (x === "--fail-open") a.failOpen = true;
    else if (x === "--host") a.host = rest.shift() ?? "";
    else if (x === "--port") a.port = Number(rest.shift());
    else if (x === "--public-dir") a.publicDir = rest.shift() ?? "";
    else if (x === "--vapid-subject") a.vapidSubject = rest.shift() ?? "";
    else if (x === "--help" || x === "-h") {
      console.log(`spendwatch — token/$ leaderboards across coding agents

usage: spendwatch [report|watch|limits|guard|route|run|eval|capacity|capacity-current|server|push-test|capacity-history-export] [options]
       spendwatch account add PROVIDER [options]
       spendwatch antigravity-login --profile primary|secondary [options]
       spendwatch antigravity-status [--json]

  report            aggregate past sessions (default)
  watch             live leaderboard, refreshes as sessions write
  limits            render Codex account quota input as a planning dashboard
  guard             exit nonzero when an account is below minimum capacity
  route TASK        preview an evidence-driven model plan; never executes it
  run TASK          execute, verify, record, and escalate a routed task
  eval [JSONL]      replay tasks through the routing policy without model calls
  capacity          archive or restore old capacity history safely
  capacity-current  read live Codex, Claude, Gemini, or OpenRouter capacity from the official account API
  antigravity-login sign a Gemini Primary or Secondary (T3 Antigravity) profile in again; see --help
  antigravity-status list Gemini profiles signed in as another account or with no sign-in, as JSON with --json
  server            serve the dashboard and deliver background Web Push alerts
  push-test         send a background test to every enrolled browser
  capacity-history-export
                    export recoverable Codex quota history (plain and .jsonl.zst rollouts) as sanitized JSONL
  account add       connect Codex or Claude using official auth

options:
  --days N          rolling window of N days instead of a calendar month
  --month YYYY-MM   report one calendar month (default: the current month)
  --months N        also aggregate the previous N-1 months, for history backfill
  --agent LIST      comma list: claude,codex,grok,pi,omp,copilot,mission,opencode,autoreview,probeport,azure,oktapod,openrouter,products,scripts,gemini,antigravity,threadvoice,wieldr (default all)
  --account STR     filter by account substring (email/label)
  --account-group X group HTML accounts by service (default) or email
  --project STR     filter project by substring
  --top N           prompt rows to show (default 12)
  --brief           TL;DR only: total, biggest hog, top automate targets
  --json            machine-readable output (report only)
  --html [PATH]     also write a standalone HTML report (default spendwatch-report.html)
  --open            open the HTML report in your browser (implies --html)
  --sqlite [PATH]   append a snapshot to a SQLite db (default spendwatch.db)
  --input PATHS     render exported report JSON instead of local logs (repeatable or comma-separated)
  --label STR       prefix local report tabs with a machine/site label
  --installation-id STR  identify a fresh machine installation when exporting
  --interval MS     watch poll interval (default 2000)
  --limits-href URL add a Capacity link to the spend report
  --spend-href URL  set the Spend detail link in the limits dashboard
  --history-href URL
                    set the History link in Capacity and Spend pages
  --history-input P import sanitized capacity history JSONL (repeatable)
  --history-html P  render the SQLite capacity archive to this HTML path
  --window W        guard session or weekly capacity (default weekly)
  --min-remaining N guard minimum remaining percentage (default 10)
  --provider P      guard a specific provider; also picks the capacity-current source
  --fail-open       guard exits 0 when capacity is unavailable
  --host HOST       server bind address (default 127.0.0.1)
  --port N          server port (default 8899)
  --public-dir PATH server dashboard directory
  --vapid-subject S Web Push contact URI, usually mailto:address

environment:
  SPENDWATCH_CAPTURE_GUARDS  trusted JSON file of historical-coverage guards (report --input --sqlite)
  SPENDWATCH_CAPTURE_DIR     trusted .../captures dir for immutable latest-scan artifacts (report --input --html)

sources:
  claude   ~/.claude/projects/**/*.jsonl        (token usage ✓)
  codex    ~/.codex/sessions/**/rollout-*.jsonl (token usage ✓)
  grok     ~/.grok/sessions/**/updates.jsonl     (token usage ✓)
  pi       ~/.pi/agent/sessions/*/*.jsonl        (token usage ✓)
  omp      ~/.omp/agent/sessions/*/*.jsonl       (oh-my-pi, token usage ✓)
  copilot  ~/.copilot/session-store.db           (token usage ✓)
  mission  ~/Projects/mission-runtime/.mission-runtime/authority.sqlite (or its usage ledger ✓; $MISSION_RUNTIME_DB_PATH)
  opencode ~/.local/share/opencode/opencode.db   (token usage ✓)
  autoreview  ~/.autoreview/usage/cloudflare-jobs.jsonl (an agent-usage.v1 ledger ✓)
  probeport, azure, oktapod, openrouter, products, scripts
           ~/.local/state/spendwatch/usage/<source>.jsonl (agent-usage.v1 ledgers ✓; $SPENDWATCH_USAGE_LEDGERS)
  threadvoice  a speech-usage.v1 JSONL ledger dir     (only from a threadvoice root of a config)
  wieldr     a speech-usage.v1 JSONL ledger dir       (only from a wieldr root of a config)
  gemini   ~/.gemini                             (when present, or a gemini root of an explicit config)
  antigravity  ~/.gemini/antigravity-cli and T3 provider homes  (agy stores; an antigravity root of an explicit config)
  gateway  <gateway state>/usage/*.jsonl         (subscription ledger; SPENDWATCH_GATEWAY_SOURCE=off to skip)

multi-account:
  Accounts are auto-detected (Claude email, Codex JWT, Grok auth.json). For roots
  (e.g. work + personal config dirs), create ~/.config/spendwatch/config.json:
    { "roots": [
        { "agent": "claude", "account": "work", "path": "~/.claude/projects" },
        { "agent": "claude", "account": "personal", "path": "~/personal/.claude/projects" }
    ] }
  Each account is tagged and shown under BY ACCOUNT; agent totals sum across them.`);
      process.exit(0);
    }
  }
  return a;
}

async function report(a: Args) {
  const periods = resolvePeriods(a, nowMs());
  const primary = primaryPeriod(periods);
  const built = a.inputs.length ? undefined : build(a, periods);
  const imported = a.inputs.length ? loadReportEvidence(a.inputs) : [];
  // Imported reports are already aggregated, so the period each machine recorded
  // is the only truth about which month they belong to. `--label` stays a
  // local-export concern: those reports were labelled when they were written.
  let byPeriod = built
    ? new Map([...reportsByPeriod(built, a)].map(([key, rows]) => [key, labelReports(rows, a.label)]))
    : groupImported(imported.map((entry) => entry.report), primary);
  if (!a.inputs.length && a.installationId) {
    byPeriod = new Map([...byPeriod].map(([key, rows]) => [key, rows.map((row) => ({ ...row, installationId: a.installationId }))]));
  }
  // Trusted guard configuration loads before anything is written, so a malformed or stale guards file stops
  // the whole run instead of silently archiving a guarded month without its guard.
  const guards = a.inputs.length && a.sqlite && !a.json ? loadCaptureGuards() : undefined;
  // Individual capture artifacts publish whenever the runtime names a capture directory, with or without
  // guards; the main page is only written after every artifact of the run is durable.
  const captureDir = a.inputs.length && !a.json && (a.html !== undefined || a.open)
    ? configuredCaptureDir(a.html ?? "spendwatch-report.html")
    : undefined;
  const preservedIncoming = [...byPeriod.values()].flat();
  let captureArtifacts: CaptureArtifactRef[] = [];
  if (captureDir) {
    const provenance = new Map(imported.map((entry) => [entry.report, entry]));
    captureArtifacts = publishCaptures(captureDir, preservedIncoming, preservedIncoming.map((row) => {
      const evidence = provenance.get(row);
      if (!evidence) throw new Error("Capture import provenance is missing");
      return evidence;
    }));
  }
  if (a.sqlite && !a.json) {
    const incoming = preservedIncoming;
    writeMonthlySpend(resolve(a.sqlite), incoming, { generatedAt: nowMs(), ...(guards ? { guards } : {}) });
    if (incoming.every((row) => row.period?.month) && !a.daysExplicit && !a.project && !a.account && !a.agents) {
      byPeriod = groupImported(loadArchivedReports(resolve(a.sqlite)), primary);
      // Render-only coverage: what the archive retained, and which published latest scan differs from it.
      if (guards?.length) {
        byPeriod = new Map([...byPeriod].map(([key, rows]) => [key, attachCaptureCoverage({
          path: resolve(a.sqlite!), guards, reports: rows, latest: incoming, artifacts: captureArtifacts,
        })]));
      }
    }
  }
  // An import is a fixed set of already-measured months, so with no month asked
  // for, show the newest one it actually contains rather than silently emptying
  // the page because the collector's calendar has already moved on.
  const shown = a.inputs.length && !a.month && !a.daysExplicit ? newestPopulated(byPeriod, primary.key) : primary.key;
  const measured = byPeriod.get(shown) ?? [];
  // Shown with each routed turn counted once where several Macs meet; `--json` passes the reports on as measured.
  const reports = settledAmong(measured, [...byPeriod.values()].flat());
  if (built) {
    // Each skipped file was logged where it failed; this line gives the count for the whole export.
    const distinct = new Set([...built.statuses.flatMap((st) => st.skipped ?? []), ...built.skipped]
      .map((entry) => `${entry.path}\n${entry.reason}`));
    if (distinct.size) process.stderr.write(skippedRolloutsLine(distinct.size) + "\n");
  }
  if (a.json) {
    // Every measured period ships in one payload so a collector can merge months
    // from several machines without a second pass over the transcripts. Imported
    // reports pass straight through, whichever months they happen to cover.
    // Multi-month payloads drop the silent sources: one idle agent would
    // otherwise contribute an empty report for every month measured.
    const payload = a.inputs.length
      ? [...byPeriod.values()].flat()
      : periods.length > 1
        ? [...byPeriod.values()].flat().filter((report) => (report.observedCalls ?? report.apiCalls) > 0)
        : measured;
    // Wait for slow consumers such as SSH to drain large reports before exit.
    await new Promise<void>((resolve, reject) => {
      process.stdout.write(JSON.stringify(payload, null, 2) + "\n", (error) =>
        error ? reject(error) : resolve(),
      );
    });
    return;
  }
  const live = reports.filter((r) => r.apiCalls > 0);
  if (a.brief) {
    process.stdout.write(renderBrief(reports));
  } else {
    const buf: string[] = [];
    if (live.length > 1) buf.push(renderOverview(reports));
    for (const r of live) buf.push(renderReport(r, { heading: false }));
    // Footnotes: why a present source reported nothing, and how a reporting source counted some of its calls.
    for (const st of built?.statuses ?? []) {
      const had = live.some((r) => r.source === st.id);
      if (!had && st.note) buf.push(`\x1b[2m· ${st.id}: ${st.note}\x1b[0m`);
      if (st.warning) buf.push(`\x1b[2m· ${st.id}: ${st.warning}\x1b[0m`);
    }
    process.stdout.write(buf.join("\n\n") + "\n");
  }

  if (a.html || a.open) {
    const out = resolve(a.html ?? "spendwatch-report.html");
    writeFileSync(out, renderHtml(reports, {
      generatedAt: nowMs(),
      days: a.days,
      // Imported reports carry the period their own machine measured; claiming
      // the collector's calendar here would relabel an August export September.
      period: a.inputs.length ? undefined : primary,
      accountGrouping: a.accountGrouping,
      limitsHref: a.limitsHref,
      historyHref: a.historyHref,
      captureRefs: captureRefsForReports(a.sqlite ? resolve(a.sqlite) : undefined, reports, guards ?? [], preservedIncoming, captureArtifacts),
    }));
    process.stdout.write(`\n\x1b[2m→ HTML report written to ${out}\x1b[0m\n`);
    if (a.open) Bun.spawn(["open", out]);
  }

  if (a.sqlite) {
    const out = resolve(a.sqlite);
    const { runId, rows } = writeSnapshot(out, reports, { generatedAt: nowMs(), days: a.days });
    process.stdout.write(`\x1b[2m→ SQLite snapshot run #${runId} (${rows} rows) appended to ${out}\x1b[0m\n`);
  }
}

async function limits(a: Args) {
  if (!a.inputs.length) throw new Error("limits requires at least one --input JSON path");
  const dashboard = loadCapacityDashboard(a.inputs);
  const accounts = dashboard.accounts;
  const notes: string[] = [];
  if (a.sqlite) {
    const out = resolve(a.sqlite);
    const live = writeCapacitySnapshot(out, accounts, { collectedAt: nowMs() });
    notes.push(`\x1b[2m→ Capacity snapshot (${live.rows} new rows) appended to ${out}\x1b[0m\n`);
    if (a.historyInputs.length) {
      const imported = await importCapacityHistory(out, a.historyInputs);
      notes.push(`\x1b[2m→ Capacity history (${imported.inserted} new rows from ${imported.accepted} records) imported\x1b[0m\n`);
    }
    // Session-equivalent forecasts are retained in the JSON contract only.
    // HTML and terminal limits do not render them, so skip their history query
    // on the time-sensitive collector export path.
    if (a.json) attachSessionEquivalentForecasts(out, accounts, nowMs());
    attachBurnForecasts(out, accounts, nowMs());
    if (a.historyHtml) {
      const historyOut = resolve(a.historyHtml);
      writeFileSync(historyOut, renderHistoryHtml(loadCapacityHistory(out), {
        capacityHref: a.html ? relative(dirname(historyOut), resolve(a.html)) || "./" : "./",
        spendHref: a.spendHref,
        months: loadMonthlySpend(out),
        coverage: historyCoverageOptions(out),
      }));
      notes.push(`\x1b[2m→ History HTML written to ${historyOut}\x1b[0m\n`);
    }
  } else if (a.historyInputs.length || a.historyHtml) {
    throw new Error("--history-input and --history-html require --sqlite");
  }
  if (a.html) {
    const out = resolve(a.html);
    writeFileSync(out, renderLimitsHtml(accounts, { generatedAt: nowMs(), spendHref: a.spendHref, historyHref: a.historyHref, sources: dashboard.sources, authentication: dashboard.authentication }));
    notes.push(`\x1b[2m→ Limits HTML written to ${out}\x1b[0m\n`);
  }
  // Burn remains part of the terminal summary. JSON also carries its
  // session-equivalent forecast when a snapshot database was supplied.
  process.stdout.write(a.json ? JSON.stringify(accounts, null, 2) + "\n" : renderLimitsText(accounts, nowMs()));
  for (const note of notes) process.stdout.write(note);
}

function guard(a: Args): number {
  if (!a.inputs.length) throw new Error("guard requires at least one --input JSON path");
  if (!Number.isFinite(a.minimumRemaining) || a.minimumRemaining < 0 || a.minimumRemaining > 100) {
    throw new Error("--min-remaining must be between 0 and 100");
  }
  const result = evaluateGuard(loadCapacityDashboard(a.inputs).accounts, {
    account: a.account,
    provider: a.provider,
    window: a.guardWindow,
    minimumPercent: a.minimumRemaining,
    failOpen: a.failOpen,
  });
  process.stdout.write(a.json ? JSON.stringify(result) + "\n" : renderGuardResult(result));
  return result.exitCode;
}

async function server(a: Args): Promise<never> {
  if (a.inputs.length !== 1) throw new Error("server requires exactly one --input capacity JSON path");
  if (!a.sqlite) throw new Error("server requires --sqlite for push subscriptions and threshold state");
  if (!Number.isInteger(a.port) || a.port < 1 || a.port > 65535) throw new Error("--port must be between 1 and 65535");
  if (!a.host || !a.publicDir) throw new Error("--host and --public-dir cannot be empty");
  if (!/^(mailto:|https:\/\/)/.test(a.vapidSubject)) throw new Error("--vapid-subject must be a mailto: or https: URI");
  return serveDashboard({
    host: a.host,
    port: a.port,
    publicDir: resolve(a.publicDir),
    capacityPath: resolve(a.inputs[0]!),
    databasePath: resolve(a.sqlite),
    vapidSubject: a.vapidSubject,
  });
}

async function pushTest(a: Args): Promise<void> {
  if (!a.sqlite) throw new Error("push-test requires --sqlite");
  if (!/^(mailto:|https:\/\/)/.test(a.vapidSubject)) throw new Error("--vapid-subject must be a mailto: or https: URI");
  const result = await testBackgroundPush(resolve(a.sqlite), a.vapidSubject);
  process.stdout.write(`Background push test: ${result.sent} sent, ${result.failed} failed${result.disabled ? `, ${result.disabled} stale disabled` : ""}\n`);
  if (result.sent === 0) process.exitCode = 69;
}

function persistQuotaSnapshot(provider: QuotaSnapshotProvider, entries: unknown[]): void {
  try {
    writeQuotaSnapshot(provider, entries);
  } catch {
    // Snapshot writes are best-effort and must never break capacity-current stdout.
  }
}

async function currentCapacity(provider: CapacityProvider | undefined, local = false): Promise<unknown[]> {
  // Report why a read failed on stderr, keeping stdout the JSON contract. A
  // caller that only sees an empty array cannot tell "sign in again" from
  // "no Claude account here", which is how an expired token stayed hidden.
  if (provider === "claude") {
    const entries = await currentClaudeCapacity(Date.now(), (failure) => {
      process.stderr.write(quotaFailureLine("claude", failure) + "\n");
    });
    persistQuotaSnapshot("claude", entries);
    return entries;
  }
  if (provider === "gemini") {
    // Opt-in by presence: with no signed-in Gemini credential this returns an
    // empty array without ever contacting Google.
    // The line itself is written by the collector's reporter, whose every part is
    // a fixed class, so the terminal never prints text this repo did not choose.
    const { currentGeminiCapacity, reportGeminiFailure } = await import("./gemini-capacity");
    // A profile signed in as another account is refused here and named on stderr. Its notice is published by the
    // collector through `antigravity-status`, so stdout stays a list of quota rows only.
    const entries = await currentGeminiCapacity(Date.now(), reportGeminiFailure);
    persistQuotaSnapshot("gemini", entries);
    return entries;
  }
  if (local || provider === "qwen") {
    const { collectLocalCapacity, LOCAL_PROVIDERS } = await import("./local-capacity-current");
    return collectLocalCapacity(local ? LOCAL_PROVIDERS : ["qwen"], undefined,
      (name, message) => process.stderr.write(quotaFailureLine(name, { reason: "unavailable", message }) + "\n"));
  }
  if (provider === "openrouter") {
    const { collectOpenRouterCapacity } = await import("./openrouter");
    const result = await collectOpenRouterCapacity();
    return result ? [result] : [];
  }
  if (provider && provider !== "codex") throw new Error("capacity-current supports codex, claude, gemini, openrouter, qwen, or local");
  const entries = await currentCodexCapacity(Date.now(), (failure) => {
    process.stderr.write(quotaFailureLine("codex", failure) + "\n");
  });
  persistQuotaSnapshot("codex", entries);
  return entries;
}

async function capacityHistoryExport(a: Args) {
  const stats = await exportCapacityHistory(a.label ?? "local");
  process.stderr.write(stampLine(`exported ${stats.records.toLocaleString()} records${stats.firstAt ? ` from ${stats.firstAt} to ${stats.lastAt}` : ""}`) + "\n");
}

// Date.now is unavailable in some sandboxed contexts; tolerate it.
function nowMs(): number {
  try {
    return Date.now();
  } catch {
    return 0;
  }
}

function watch(a: Args) {
  if (a.inputs.length) throw new Error("--input is only supported by report");
  // Watch is a live tail, so it stays on a rolling window rather than resetting
  // to an empty screen at midnight on the first of the month.
  if (!a.daysExplicit) a.days = 1;
  const built = build(a, [watchPeriod(Date.now(), a.days)], { watching: true });
  const sinceMs = Date.now() - a.days * 86400_000;
  const draw = () => {
    const reports = reportsFrom(built, a).filter((r) => r.apiCalls > 0);
    const buf: string[] = [];
    if (reports.length > 1) buf.push(renderOverview(reports));
    for (const r of reports) buf.push(renderReport(r, { heading: false }));
    process.stdout.write("\x1b[2J\x1b[H" + buf.join("\n\n") + `\n\n\x1b[2m${new Date().toLocaleTimeString()} watching — ctrl-c to exit\x1b[0m\n`);
  };
  draw();
  setInterval(() => {
    if (pollWatched(built, discover({ sinceMs, agents: a.agents }), a) > 0) draw();
  }, a.interval);
}

async function runCli(argv: string[]): Promise<void> {
if (argv[0] === "antigravity-login") {
  process.exitCode = await runAntigravityLoginCommand(argv) ?? 1;
  return;
}
if (argv[0] === "antigravity-status") {
  process.exitCode = runAntigravityStatusCommand(argv) ?? 1;
  return;
}
if (argv.length === 1 && argv[0] === "openrouter-prices-refresh") {
  const { refreshOpenRouterPrices } = await import("./openrouter-prices");
  const prices = await refreshOpenRouterPrices();
  process.stdout.write(JSON.stringify({ updatedAt: prices.updatedAt, models: prices.models.length }) + "\n");
  return;
}
if (runTokenCommand(argv)) return;
if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-V")) {
  process.stdout.write(`${packageMetadata.version}\n`);
  process.exit(0);
}
const routeExit = runRouteCommand(argv);
if (routeExit !== undefined) {
  process.exitCode = routeExit;
} else {
  const runExit = await runRunCommand(argv);
  if (runExit !== undefined) {
    process.exitCode = runExit;
  } else {
    const capacityExit = await runCapacityCommand(argv);
    if (capacityExit !== undefined) {
      process.exitCode = capacityExit;
    } else {
      const evalExit = runEvalCommand(argv);
      if (evalExit !== undefined) {
        process.exitCode = evalExit;
      } else {
        const accountArgs = parseAccountArgs(argv);
        if (accountArgs) {
          console.log(await addAccount(accountArgs));
          process.exit(0);
        }
        const args = parseArgs(argv);
        if (args.cmd === "watch") watch(args);
        else if (args.cmd === "capacity-current") process.stdout.write(JSON.stringify(await currentCapacity(args.provider, args.localCapacity), null, 2) + "\n");
        else if (args.cmd === "limits") await limits(args);
        else if (args.cmd === "guard") process.exitCode = guard(args);
        else if (args.cmd === "server") await server(args);
        else if (args.cmd === "push-test") await pushTest(args);
        else if (args.cmd === "capacity-history-export") await capacityHistoryExport(args);
        else await report(args);
      }
    }
  }
}
}

const argv = process.argv.slice(2);
try {
  await runCli(argv);
  // A command that opened the managed archive and completed proves any outage before it is
  // over: clear the consecutive-failure count so the next outage earns its warning again.
  // Commands that never opened the archive leave the count alone; the production job runs
  // archive-free input validation before every archive write, and letting those clear it
  // would hold a sustained outage below the threshold forever.
  if (managedArchiveOpened()) recordArchiveSuccess();
} catch (error) {
  // The managed layer affirmed the archive is briefly unreachable: write one sanitized
  // line, keep a bounded warning visible to the operator, and exit for the next scheduled
  // run to retry, instead of reporting an incident and rethrowing a raw crash. Every
  // other error — including a wrong credential or an unverified certificate — keeps the
  // existing report-then-rethrow behaviour.
  const temporaryExit = await handleCliFailure(error, argv, {
    report: reportOperationalError,
    writeStderr: (line) => process.stderr.write(stampLine(line)),
  });
  if (temporaryExit !== undefined) {
    process.exitCode = temporaryExit;
  } else {
    // The raw crash that follows is Bun's own output; this timed line names the command that failed first.
    process.stderr.write(jobFailureLine({ provider: "spendwatch", step: `${argv[0] ?? "report"} command`, error }) + "\n");
    throw error;
  }
}
