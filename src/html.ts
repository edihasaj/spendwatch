// Renders a standalone, self-contained HTML report from spendwatch reports.
import type { Report, ReportPeriod, ToolRow, PromptRow } from "./aggregate";
import { BRAND_HEAD_HTML } from "./branding";
import { THEME_HEAD_HTML, THEME_CSS, THEME_CONTROL_HTML } from "./theme";
import { fmtTok as plainTok, fmtUsd as plainUsd } from "./render";
import {
  mergeReports,
  reportBreakdowns,
  sourceLabel,
  type AccountGrouping,
  type SpendBreakdown,
} from "./reports";
import {
  COVERAGE_ARTIFACT_WARNING,
  COVERAGE_WARNING,
  type CaptureCoverage,
  type CaptureReference,
} from "./report-coverage";
import { isLocalQwenModel } from "./local-qwen-model";
import { localShare, mergeSubagentUsage, validateSubagentUsage, type SubagentUsage } from "./subagents";
import { validateProviderUsage } from "./provider-usage-report";

function localDate(ts: number): string {
  const at = new Date(ts);
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
}

function accountCoverage(reports: Report[]): string {
  const codex = reports.filter((report) => report.source.split(":").at(-1) === "codex");
  if (!codex.length) return "";
  let matched = 0, profile = 0, unknown = 0, legacy = 0;
  for (const report of codex) {
    const coverage = report.accountAttribution;
    if (!coverage || coverage.configuredRoute + coverage.profile + coverage.unknown !== report.apiCalls) {
      legacy += report.apiCalls;
      continue;
    }
    matched += coverage.configuredRoute;
    profile += coverage.profile;
    unknown += coverage.unknown;
  }
  return `<details class="account-coverage"><summary>Codex account coverage · ${matched.toLocaleString()} route matches · ${unknown.toLocaleString()} unknown</summary><p>Historical route labels use dated gateway configuration. ${profile.toLocaleString()} calls use profile labels; ${legacy.toLocaleString()} older calls have unverified account labels. Account totals follow recorded evidence.</p></details>`;
}

function collectionCoverage(reports: Report[], captureRefs: Record<string, { json: string; html: string }>): string {
  const rows = reports.map((report) => {
    const measured = report.tokenDays?.measuredAt;
    const captured = measured && Number.isFinite(measured) && measured > 0
      ? new Date(measured).toISOString().replace("T", " ").slice(0, 16) + " UTC"
      : "Historical capture time unavailable";
    // Published latest-scan artifacts of a guarded scope, linked beside the capture line.
    const ref = captureRefs[report.source];
    const artifact = ref && safeHref(ref.html) && safeHref(ref.json)
      ? ` · <a href="${esc(ref.html)}">View latest scan</a> · <a href="${esc(ref.json)}">Download latest recorded data</a>` : "";
    return `<li>${esc(sourceLabel(report.source))} · ${esc(captured)}${artifact}</li>`;
  }).join("");
  const warnings = [...new Set(reports.flatMap((report) => report.lineageWarning ? [report.lineageWarning] : []))];
  return `<details class="account-coverage"><summary>Source captures · ${reports.length} machine-agent snapshots${warnings.length ? " · restored history has a coverage gap" : ""}</summary><p>Spend and history reflect these captures. Capacity has its own automatic refresh.</p>${warnings.map(warning => `<p>${esc(warning)}</p>`).join("")}<ul>${rows}</ul></details>`;
}

const esc = (s: string) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

// Archived reports are old JSON: a figure is only a number by convention, so it is escaped like any text.
const fmtTok = (n: number) => esc(plainTok(n));
const fmtUsd = (n: number) => esc(plainUsd(n));
const fmtCount = (n: number) => esc(n.toLocaleString("en-US"));

/**
 * Hrefs arrive from data (guard files, published artifact names), so only conservative relative paths pass as
 * URLs; anything else renders as escaped text instead of a link.
 */
const safeHref = (href: string): string | undefined =>
  /^[A-Za-z0-9._~!$()*+,=:@/-]+$/.test(href) && !href.includes("//") && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(href)
    ? href
    : undefined;

const isoInstant = (value: string | null): string =>
  value ? value.replace("T", " ").slice(0, 16) + " UTC" : "capture time not recorded";

/** One side of a guarded month: what that capture recorded, with its own hash and (when published) its links. */
function coverageReference(name: string, reference: CaptureReference): string {
  const htmlHref = reference.htmlHref && safeHref(reference.htmlHref);
  const jsonHref = reference.jsonHref && safeHref(reference.jsonHref);
  const links = htmlHref || jsonHref
    ? `${htmlHref ? `<a class="button" href="${htmlHref}">View latest scan</a>` : ""}` +
      `${jsonHref ? `<a class="button" href="${jsonHref}">Download latest recorded data</a>` : ""}`
    : `${reference.htmlHref ? ` <code>${esc(reference.htmlHref)}</code>` : ""}` +
      `${reference.jsonHref ? ` <code>${esc(reference.jsonHref)}</code>` : ""}`;
  return `<div class="capture-ref"><b>${esc(name)}</b><span>${esc(fmtTok(reference.tokens))} tokens · ${fmtCount(reference.observedCalls)} observed calls · captured ${esc(isoInstant(reference.capturedAt))}</span><code>${esc(reference.reportSha256)}</code>${links}</div>`;
}

/**
 * The coverage banners. A retained view shows the preserved archive beside the separately published latest scan;
 * a latest-scan artifact page says what it is and lists its own exact counts. Numeric totals elsewhere on the
 * page stay the retained archive's — the two captures are never added together.
 */
function coverageBanner(reports: Report[], coverage?: CaptureCoverage, artifactFileName?: string): string {
  const latestMode = coverage?.status === "latest-scan";
  const retained = latestMode ? [] : reports.flatMap((report) => (report.captureCoverage ? [report.captureCoverage] : []));
  if (!latestMode && !retained.length) return "";
  if (latestMode) {
    const source = reports[0];
    const models = source ? source.models.length : 0;
    const accounts = source ? source.accounts.length : 0;
    const days = source ? new Set((source.tokenDays?.rows ?? []).map((row) => row.day)).size : 0;
    return `<section class="capture-coverage" role="note"><h4>Latest scan · separate capture</h4><p>${esc(COVERAGE_ARTIFACT_WARNING)}</p><p>This scan recorded ${models.toLocaleString("en-US")} model row${models === 1 ? "" : "s"}, ${accounts.toLocaleString("en-US")} account${accounts === 1 ? "" : "s"}, and ${days.toLocaleString("en-US")} day${days === 1 ? "" : "s"}.</p><p>Capture time ${esc(isoInstant(coverage!.retained.capturedAt))} · <code>${esc(coverage!.retained.reportSha256)}</code>${artifactFileName ? ` · this file is <code>${esc(artifactFileName)}.html</code>` : ""}.</p></section>`;
  }
  return `<section class="capture-coverage" role="note"><h4>Historical coverage unresolved</h4><p>${esc(COVERAGE_WARNING)}</p>${retained.map((item) => {
    const head = `${sourceLabel(item.scope.source)} · ${item.scope.month}${item.scope.installationId ? ` · installation ${item.scope.installationId}` : ""} · ${item.scope.timeZone ?? "Timezone unavailable"}`;
    return `<div class="capture-scope"><p class="capture-scope-head">${esc(head)}</p>${coverageReference("Preserved archive", item.retained)}${item.latest ? coverageReference("Latest scan", item.latest) : ""}</div>`;
  }).join("")}</section>`;
}

interface Col {
  head: string;
  num?: boolean;
  bar?: boolean; // draw a heat bar behind this cell
  html?: boolean;
}

function dataTable(cols: Col[], rows: string[][], barValues?: number[]): string {
  const max = barValues ? Math.max(1, ...barValues) : 1;
  const head = cols.map((c) => `<th class="${c.num ? "num" : ""}">${esc(c.head)}</th>`).join("");
  const body = rows
    .map((r, ri) => {
      const cells = r
        .map((cell, ci) => {
          const c = cols[ci];
          const pct = c.bar && barValues ? Math.round((barValues[ri] / max) * 100) : 0;
          const bar = c.bar ? `<span class="bar" style="width:${pct}%"></span>` : "";
          return `<td data-l="${esc(c.head)}" class="${c.num ? "num" : ""} ${c.bar ? "barcell" : ""}">${bar}<span class="v">${c.html ? cell : esc(cell)}</span></td>`;
        })
        .join("");
      return `<tr style="--i:${ri}">${cells}</tr>`;
    })
    .join("");
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

// Tool/command table with a click-to-expand drill-down of actual invocations.
function toolTable(rows: ToolRow[], firstHead: string, limit: number): string {
  const r = rows.slice(0, limit);
  const max = Math.max(1, ...r.map((t) => t.resultTok));
  const body = r
    .map((t, ri) => {
      const pct = Math.round((t.resultTok / max) * 100);
      const samples = (t.samples ?? []).filter((s) => s.detail && s.detail.trim()).slice(0, 30);
      const has = samples.length > 0;
      const cells =
        `<td class="barcell ${has ? "expand" : ""}"><span class="bar" style="width:${pct}%"></span><span class="v">${has ? '<span class="caret">▸</span>' : ""}${esc(t.name)}</span></td>` +
        `<td class="num"><span class="v">${esc(String(t.calls))}</span></td>` +
        `<td class="num"><span class="v">${fmtTok(t.argTok)}</span></td>` +
        `<td class="num"><span class="v">${fmtTok(t.resultTok)}</span></td>` +
        `<td class="num"><span class="v">${fmtUsd(t.ctxCost)}</span></td>`;
      const main = `<tr class="trow ${has ? "has-drill" : ""}" style="--i:${ri}">${cells}</tr>`;
      if (!has) return main;
      const drillRows = samples
        .map(
          (s) =>
            `<div class="drow"><span class="dcmd">${esc(s.detail.length > 160 ? s.detail.slice(0, 159) + "…" : s.detail)}</span><span class="dn">×${esc(String(s.count))}</span><span class="dt">${fmtTok(s.resultTok)} tok</span></div>`,
        )
        .join("");
      const drill = `<tr class="drill"><td colspan="5"><div class="drillbox"><div class="dhead">top invocations by result tokens — what to automate</div>${drillRows}</div></td></tr>`;
      return main + drill;
    })
    .join("");
  return `<table><thead><tr><th>${esc(firstHead)}</th><th class="num">calls</th><th class="num">arg tok</th><th class="num">result tok</th><th class="num">ctx $</th></tr></thead><tbody>${body}</tbody></table>`;
}

function promptTable(rows: PromptRow[]): string {
  return dataTable(
    [{ head: "tokens", num: true, bar: true }, { head: "out tok", num: true }, { head: "$ est.", num: true }, { head: "tools", num: true }, { head: "project" }, { head: "prompt" }],
    rows.map((p) => [fmtTok(p.tokens), fmtTok(p.outTok), fmtUsd(p.cost), String(p.toolCalls), p.project, p.text.replace(/\s+/g, " ").trim().slice(0, 160)]),
    rows.map((p) => p.tokens),
  );
}

/** Transcript-derived OpenRouter route detail. This deliberately excludes the account Activity API. */
function openRouterUsageSections(report: Report): string[] {
  const usage = validateProviderUsage(report.providerUsage, report)?.find((item) => item.provider === "openrouter");
  if (!usage) return [];
  const models = new Map<string, { tokens: number; cost: number; calls: number; unpricedCalls: number }>();
  const days = new Map<string, { tokens: number; cost: number; calls: number; unpricedCalls: number }>();
  const months = new Map<string, { tokens: number; cost: number; calls: number; unpricedCalls: number }>();
  for (const row of usage.rows) {
    for (const [key, map] of [[row.model, models], [row.day, days], [row.day.slice(0, 7), months]] as const) {
      const item = map.get(key) ?? { tokens: 0, cost: 0, calls: 0, unpricedCalls: 0 };
      item.tokens += row.tokens; item.cost += row.cost; item.calls += row.calls; item.unpricedCalls += row.unpricedCalls;
      map.set(key, item);
    }
  }
  const table = (label: string, rows: Map<string, { tokens: number; cost: number; calls: number; unpricedCalls: number }>) => {
    const ordered = [...rows.entries()].sort((a, b) => b[1].tokens - a[1].tokens || a[0].localeCompare(b[0]));
    return dataTable(
      [{ head: label, bar: true }, { head: "tokens", num: true }, { head: "calls", num: true }, { head: "$ est.", num: true }],
      ordered.map(([key, row]) => [key, fmtTok(row.tokens), row.unpricedCalls ? `${row.calls.toLocaleString()} · ${row.unpricedCalls} unpriced` : row.calls.toLocaleString(), row.unpricedCalls ? "unavailable" : fmtUsd(row.cost)]),
      ordered.map(([, row]) => row.tokens),
    );
  };
  return [section(
    "OpenRouter route usage",
    `${fmtTok(usage.tokens)} tokens · ${usage.calls.toLocaleString()} calls · ${usage.unpricedCalls ? `${usage.unpricedCalls} call${usage.unpricedCalls === 1 ? "" : "s"} lack a dated rate` : `${fmtUsd(usage.cost)} transcript estimate`}`,
    `${table("model", models)}<details class="provider-history"><summary>By month</summary>${table("month (UTC)", months)}</details><details class="provider-history"><summary>By day</summary>${table("day (UTC)", days)}</details><p class="provider-note">This is machine-transcript route evidence. OpenRouter’s account billed total and its limited retained activity history are shown separately in Capacity, so neither is added here.</p>`,
  )];
}

/** Subagent spend: overall, by role and by individual agent. A projection of calls already in the totals. */
/** `total` is the report's own token total: sources that record no subagents would otherwise be missing from the base. */
function subagentSections(usage: SubagentUsage | undefined, total?: number): string[] {
  if (!usage || usage.subagent.calls === 0) return [];
  const all = Math.max(total ?? 0, usage.main.tokens + usage.subagent.tokens);
  const pct = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : "0%");
  const modelText = (models: Array<{ model: string; tokens: number }>, total: number) =>
    models.slice(0, 3).map((m) => `${m.model}${isLocalQwenModel(m.model) ? " (local)" : ""} ${pct(m.tokens, total)}`).join(" · ");
  const roles = dataTable(
    [{ head: "role", bar: true }, { head: "tokens", num: true }, { head: "share", num: true }, { head: "calls", num: true }, { head: "sessions", num: true }, { head: "$ est.", num: true }, { head: "models" }],
    usage.roles.map((r) => [r.role, fmtTok(r.tokens), pct(r.tokens, usage.subagent.tokens), r.calls.toLocaleString(), r.sessions.toLocaleString(), fmtUsd(r.cost), modelText(r.models, r.tokens)]),
    usage.roles.map((r) => r.tokens),
  );
  const agents = usage.agents.length ? dataTable(
    [{ head: "agent", bar: true }, { head: "role" }, { head: "tokens", num: true }, { head: "calls", num: true }, { head: "$ est.", num: true }, { head: "model" }],
    usage.agents.map((a) => [a.path ? `${a.name} · ${a.path}` : a.name, a.role, fmtTok(a.tokens), a.calls.toLocaleString(), fmtUsd(a.cost), a.models.map((m) => `${m}${isLocalQwenModel(m) ? " (local)" : ""}`).join(", ")]),
    usage.agents.map((a) => a.tokens),
  ) : "";
  const local = Math.round(localShare(usage) * 100);
  // Collapsed by default: the role table is wide, and the headline already says what matters.
  const headline = `${fmtTok(usage.subagent.tokens)} of ${fmtTok(all)} tokens (${pct(usage.subagent.tokens, all)}) · ${usage.subagent.calls.toLocaleString()} calls · ${fmtUsd(usage.subagent.cost)} est. · ${local}% on local models`;
  return [`<details class="block subagents"><summary><strong>Subagents</strong><span class="sub">${esc(headline)}</span></summary><div class="section-body" tabindex="0" role="region" aria-label="Subagents">${roles}${agents ? `<details class="provider-history"><summary>By individual agent (largest ${usage.agents.length})</summary>${agents}</details>` : ""}</div></details>`];
}

function section(title: string, sub: string, body: string): string {
  return `<section class="block"><h3>${esc(title)}<span class="sub">${esc(sub)}</span></h3><div class="section-body" tabindex="0" role="region" aria-label="${esc(title)}">${body}</div></section>`;
}

function serviceName(source: string): string {
  const split = source.lastIndexOf(":");
  return sourceLabel(split > 0 ? source.slice(split + 1) : source);
}

function accountKey(source: string, account: string, grouping: AccountGrouping): string {
  return grouping === "email" ? account : `${serviceName(source)} · ${account}`;
}

function accountChipNumbers(reports: Report[], grouping: AccountGrouping): Map<string, number> {
  const identities = new Map<string, Set<string>>();
  for (const report of reports) {
    const scope = grouping === "email" ? "all" : serviceName(report.source);
    const accounts = identities.get(scope) ?? new Set<string>();
    for (const account of report.accounts) accounts.add(account.account);
    identities.set(scope, accounts);
  }
  const numbers = new Map<string, number>();
  for (const [scope, accounts] of identities) {
    [...accounts].sort((a, b) => a.localeCompare(b)).forEach((account, index) => {
      const key = grouping === "email" ? account : `${scope} · ${account}`;
      numbers.set(key, index + 1);
    });
  }
  return numbers;
}

function accountIdentity(label: string, number?: number): string {
  const chip = number
    ? `<span class="account-chip" aria-label="Account ${number}">Account ${number}</span>`
    : "";
  return `<span class="account-identity">${chip}<span class="account-name">${esc(label)}</span></span>`;
}

function breakdownTable(
  rows: SpendBreakdown[],
  totalTokens: number,
  accountNumbers?: Map<string, number>,
): string {
  const max = Math.max(1, ...rows.map((row) => row.tokens));
  return `<div class="break-list">${rows.map((row, index) => {
    const share = totalTokens ? (row.tokens / totalTokens) * 100 : 0;
    const width = (row.tokens / max) * 100;
    return `<div class="break-row" style="--i:${index}">
      <div class="break-main"><span class="break-name">${accountNumbers ? accountIdentity(row.label, accountNumbers.get(row.label)) : esc(row.label)}</span><span class="break-value">${fmtTok(row.tokens)} tok <em>${share.toFixed(0)}%</em></span></div>
      <div class="break-track"><span style="width:${width.toFixed(1)}%"></span></div>
      <div class="break-meta">${fmtUsd(row.cost)} estimated · ${fmtCount(row.calls)} calls · ${fmtCount(row.sessions)} sessions</div>
    </div>`;
  }).join("")}</div>`;
}

function agentPanel(
  r: Report,
  idx: number,
  accountGrouping: AccountGrouping,
  accountNumbers: Map<string, number>,
  combinedAccountTitle?: string,
): string {
  const stat = (label: string, val: string) => `<div class="stat"><span class="n">${val}</span><span class="l">${esc(label)}</span></div>`;
  const stats = `<div class="stats">${stat("tokens", fmtTok(r.totalTokens))}${stat("estimated spend", fmtUsd(r.totalCost))}${stat("API calls", r.apiCalls.toLocaleString())}${stat("sessions", String(r.sessions))}</div>`;
  const parts: string[] = [stats];
  parts.push(...openRouterUsageSections(r));
  // Subagents are shown once, merged across sources, at the bottom of the overview.
  if (r.accounts.length > 1)
    parts.push(
      section(
        combinedAccountTitle ?? "By account",
        combinedAccountTitle
          ? `merged across machines (${fmtTok(r.totalTokens)} tok · ${fmtUsd(r.totalCost)})`
          : `same service · summed above (${fmtTok(r.totalTokens)} tok · ${fmtUsd(r.totalCost)})`,
        dataTable(
          [{ head: "account", bar: true, html: true }, { head: "tokens", num: true }, { head: "$ est.", num: true }, { head: "calls", num: true }, { head: "sessions", num: true }],
          r.accounts.map((x) => {
            const key = combinedAccountTitle ? x.account : accountKey(r.source, x.account, accountGrouping);
            return [accountIdentity(x.account, accountNumbers.get(key)), fmtTok(x.tokens), fmtUsd(x.cost), x.calls.toLocaleString(), String(x.sessions)];
          }),
          r.accounts.map((x) => x.tokens),
        ),
      ),
    );
  if (r.targets.length)
    parts.push(
      section(
        "Automate — top targets",
        "cost × frequency × friction — build a CLI/MCP for these",
        dataTable(
          [{ head: "command", bar: true }, { head: "calls", num: true }, { head: "ctx $", num: true }, { head: "err%", num: true }, { head: "why" }],
          r.targets.map((t) => [t.command, t.calls.toLocaleString(), fmtUsd(t.ctxCost), t.errPct >= 0.01 ? `${Math.round(t.errPct * 100)}%` : "·", t.reason]),
          r.targets.map((t) => t.score),
        ),
      ),
    );
  if (r.tools.length) parts.push(section("By tool", "ctx $ = cost results impose via cache write + rereads", toolTable(r.tools, "tool", 20)));
  if (r.bash.length) parts.push(section("By command", "shell calls split by executable", toolTable(r.bash, "command", 14)));
  const deep = r.deep.filter((t) => t.name.includes(" "));
  if (deep.length) parts.push(section("By command — deep", "executable + subcommand / ssh remote — what to build a CLI for", toolTable(deep, "command", 20)));
  if (r.prompts.length) parts.push(section("By prompt", "spend attributed to the active prompt (⑂ = subagent / task)", promptTable(r.prompts)));
  if (r.models.length)
    parts.push(
      section(
        "By model",
        "",
        dataTable(
          [{ head: "model", bar: true }, { head: "tokens", num: true }, { head: "calls", num: true }, { head: "in", num: true }, { head: "out", num: true }, { head: "cache rd", num: true }, { head: "cache wr", num: true }, { head: "$ est.", num: true }],
          r.models.map((m) => [m.model, fmtTok(m.inTok + m.outTok + m.cacheReadTok + m.cacheWriteTok), m.unpricedCalls ? `${m.calls} · ${m.unpricedCalls} unpriced` : String(m.calls), fmtTok(m.inTok), fmtTok(m.outTok), fmtTok(m.cacheReadTok), fmtTok(m.cacheWriteTok), m.unpricedCalls ? "unavailable" : fmtUsd(m.cost)]),
          r.models.map((m) => m.inTok + m.outTok + m.cacheReadTok + m.cacheWriteTok),
        ),
      ),
    );
  if (r.projects.length)
    parts.push(
      section(
        "By project",
        "",
        dataTable(
          [{ head: "project", bar: true }, { head: "tokens", num: true }, { head: "$ est.", num: true }],
          r.projects.slice(0, 16).map((p) => [p.project, fmtTok(p.tokens), fmtUsd(p.cost)]),
          r.projects.slice(0, 16).map((p) => p.tokens),
        ),
      ),
    );
  return `<div class="panel${idx === 0 ? " active" : ""}" data-panel="${esc(r.source)}">${parts.join("")}</div>`;
}

export function renderHtml(
  reports: Report[],
  opts: {
    generatedAt: number;
    days: number;
    period?: ReportPeriod;
    accountGrouping?: AccountGrouping;
    limitsHref?: string;
    historyHref?: string;
    /** Standalone capture coverage state; `latest-scan` marks a separately published artifact page. */
    coverage?: CaptureCoverage;
    /** Published latest-scan artifact links, keyed by displayed source, listed under the source captures. */
    captureRefs?: Record<string, { json: string; html: string }>;
    /** Set only when rendering a published artifact: the artifact's file-name stem, shown for verification. */
    artifactFileName?: string;
  },
): string {
  const sources = reports.filter((r) => r.apiCalls > 0).sort((a, b) => b.totalTokens - a.totalTokens);
  const accountGrouping = opts.accountGrouping ?? "service";
  const accountTitle = accountGrouping === "service" ? "By service & account" : "By account email";
  const combined = mergeReports(sources, "all", accountGrouping);
  const live = sources.length > 1 ? [combined, ...sources] : sources;
  const total = combined.totalCost;
  const totalTokens = combined.totalTokens;
  const since = combined.sinceTs;
  // Local date, because month boundaries are local: a September report that
  // reads "since 2026-08-31" looks like a leak rather than midnight in UTC+2.
  const sinceStr = since && isFinite(since) ? localDate(since) : "?";
  const genStr = new Date(opts.generatedAt).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const period = opts.period ?? combined.period;
  // A calendar month reads as an accumulating balance, so say so rather than
  // implying the page covers a fixed-length trailing window.
  const periodCopy = period
    ? period.month
      ? `${period.label}${opts.generatedAt < period.to ? " so far" : ""}`
      : period.label
    : `the last ${opts.days} ${opts.days === 1 ? "day" : "days"}`;
  const dimensions = reportBreakdowns(sources, accountGrouping);
  const accountNumbers = accountChipNumbers(sources, accountGrouping);

  const overview = [
    section("By machine", "where the usage happened", breakdownTable(dimensions.machines, totalTokens)),
    section(
      accountTitle,
      accountGrouping === "service"
        ? "same service and identity merged across machines"
        : "same email merged across machines and services",
      breakdownTable(dimensions.accounts, totalTokens, accountNumbers),
    ),
    section("By agent", "same agent merged across machines", breakdownTable(dimensions.agents, totalTokens)),
    ...subagentSections(mergeSubagentUsage(sources.map((r) => validateSubagentUsage(r.subagents))), totalTokens),
  ].join("");

  const tabs = live.map((r, i) => `<button class="tab${i === 0 ? " active" : ""}" data-tab="${esc(r.source)}">${esc(sourceLabel(r.source))} <em>${fmtTok(r.totalTokens)} tok</em><small>${fmtUsd(r.totalCost)}</small></button>`).join("");
  const panels = live
    .map((r, i) => agentPanel(r, i, accountGrouping, accountNumbers, r.source === "all" ? accountTitle : undefined))
    .join("");

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
${BRAND_HEAD_HTML}
${THEME_HEAD_HTML}
<title>${opts.coverage?.status === "latest-scan" ? esc(`spendwatch — latest scan ${opts.coverage.scope.source} ${opts.coverage.scope.month}`) : "spendwatch — agent spend report"}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Fragment+Mono:ital@0;1&family=Manrope:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
:root{
  --bg:#0a0c0f;--panel:#11151a;--panel2:#151a20;--line:#29313a;--ink:#f2f5f7;--dim:#89939d;
  --amber:#68d5dc;--amber2:#2aa7b3;--ember:#f27b70;--green:#75d598;--violet:#8ea9ff;
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;min-height:100vh;background:var(--bg);color:var(--ink);font-family:"Manrope",sans-serif;font-size:13px;line-height:1.5;
  background-image:linear-gradient(var(--grid,rgba(255,255,255,.018)) 1px,transparent 1px),linear-gradient(90deg,var(--grid,rgba(255,255,255,.018)) 1px,transparent 1px),radial-gradient(800px 500px at 50% -180px,rgba(104,213,220,.13),transparent 70%);background-size:38px 38px,38px 38px,auto}
.wrap{width:min(1120px,calc(100% - 36px));margin:0 auto;padding:30px 0 80px}
h1,h2,h3{font-family:"Manrope",sans-serif;letter-spacing:-.025em}
.topbar{display:flex;align-items:center;gap:20px;padding-bottom:26px;border-bottom:1px solid var(--line)}
.brand{font-family:"Fragment Mono",monospace;font-size:14px;letter-spacing:-.04em}.brand b{color:var(--amber);font-weight:400}
.nav{display:flex;gap:5px;margin-left:18px;padding:4px;background:var(--nav-bg,#0d1014);border:1px solid var(--line,#20262d);border-radius:9px}.nav a{padding:7px 11px;border-radius:6px;color:var(--dim);text-decoration:none;font-size:12px;font-weight:600}.nav a.active{color:var(--ink);background:var(--panel2)}
.top-actions{margin-left:auto;display:flex;gap:8px}.button{appearance:none;border:1px solid var(--line);background:var(--panel);color:var(--ink);border-radius:8px;padding:9px 12px;font:600 12px "Manrope",sans-serif;cursor:pointer;text-decoration:none;transition:border-color .15s,transform .15s}.button:hover{border-color:#52606d;transform:translateY(-1px)}.button.primary{border-color:rgba(104,213,220,.5);background:rgba(104,213,220,.09);color:var(--accent-text,#bdf5f7)}
.report-hero{display:grid;grid-template-columns:1fr auto;gap:28px;align-items:end;padding:44px 0 30px}.eyebrow{margin:0 0 8px;color:var(--amber);font:12px "Fragment Mono",monospace;text-transform:uppercase;letter-spacing:.12em}.report-hero h1{font-size:clamp(34px,6vw,58px);line-height:.98;letter-spacing:-.055em;margin:0}.report-hero h1 span{color:var(--subtle,#75808a)}.hero-copy{margin:16px 0 0;color:var(--dim);font-size:14px;max-width:680px}.head-total{text-align:right;padding-bottom:4px}.head-total .big{font:28px "Fragment Mono",monospace;color:var(--amber)}.head-total .exact{font:10px "Fragment Mono",monospace;color:var(--dim);margin-top:2px}.head-total .cost{font:13px "Fragment Mono",monospace;color:var(--ink);margin-top:5px}.head-total .meta{color:var(--dim);font:10px "Fragment Mono",monospace;margin-top:6px;max-width:330px}
.overview{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:18px;margin-bottom:30px}
.overview .block{margin-top:0;min-width:0}
.account-coverage{grid-column:1/-1;margin:0;padding:12px 14px;border:1px solid var(--line);border-radius:9px;color:var(--dim);font-size:12px}.account-coverage summary{cursor:pointer;color:var(--ink)}.account-coverage p{margin:10px 0 0;max-width:800px}
.capture-coverage{grid-column:1/-1;margin:0 0 18px;padding:12px 14px;border:1px dashed rgba(230,154,115,.5);border-radius:9px;background:rgba(230,154,115,.05);color:var(--notice,#d8b199);font-size:12px}
.capture-coverage h4{margin:0 0 6px;color:var(--ink);font:11px "Fragment Mono",monospace;text-transform:uppercase;letter-spacing:.1em}
.capture-coverage p{margin:8px 0 0}
.capture-scope{margin-top:10px;padding-top:8px;border-top:1px solid var(--line)}
.capture-scope-head{color:var(--dim);font:10px "Fragment Mono",monospace;text-transform:uppercase;letter-spacing:.08em;margin:0}
.capture-ref{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 12px;margin:6px 0 2px}
.capture-ref b{color:var(--ink)}
.capture-ref code{font:10px "Fragment Mono",monospace;color:var(--dim);overflow-wrap:anywhere}
.break-list{height:calc(100% - 27px);background:var(--card-fill,linear-gradient(145deg,rgba(21,26,32,.98),rgba(15,19,24,.98)));border:1px solid var(--line);border-radius:12px;overflow:hidden}
.break-row{padding:12px 14px;border-bottom:1px solid var(--line);animation:rise .5s both;animation-delay:calc(var(--i)*35ms)}
.break-row:last-child{border-bottom:none}
.break-main{display:flex;align-items:baseline;justify-content:space-between;gap:12px}
.break-name{font-weight:500;min-width:0;overflow-wrap:anywhere}
.account-identity{display:inline-flex;align-items:center;gap:8px;min-width:0;max-width:100%}
.account-chip{flex:none;padding:2px 7px;border:1px solid rgba(104,213,220,.32);border-radius:6px;background:rgba(104,213,220,.08);
  color:var(--amber);font:9px "Fragment Mono",monospace;line-height:1.5;letter-spacing:.06em;text-transform:uppercase;white-space:nowrap}
.account-name{min-width:0;overflow-wrap:anywhere}
.break-value{flex:none;font-variant-numeric:tabular-nums}
.break-value em{color:var(--dim);font-style:normal}
.break-track{height:5px;background:var(--track-bg,#0a0b0e);border-radius:4px;overflow:hidden;margin:8px 0 6px}
.break-track span{display:block;height:100%;border-radius:4px;background:linear-gradient(90deg,var(--amber2),var(--amber));animation:grow 1s cubic-bezier(.2,.8,.2,1) both}
.break-meta{color:var(--dim);font-size:10px}
.tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:22px}
.tab{font-family:"Fragment Mono";font-size:12px;color:var(--dim);background:var(--panel);border:1px solid var(--line);
  padding:9px 15px;border-radius:10px;cursor:pointer;transition:.15s}
.tab em{font-style:normal;color:var(--amber);margin-left:5px}.tab small{color:var(--dim);font-size:10px;margin-left:6px}
.tab:hover{color:var(--ink);border-color:#33414f}
.tab.active{color:var(--ink);background:var(--panel2);border-color:var(--amber2);box-shadow:0 0 0 1px rgba(240,136,62,.25)}
.panel{display:none}.panel.active{display:block}
.stats{display:flex;gap:14px;flex-wrap:wrap;margin-bottom:8px}
.stat{flex:1;min-width:150px;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px 18px}
.stat .n{display:block;font-family:"Fragment Mono";font-size:24px;font-weight:400}
.stat .l{display:block;color:var(--dim);font-size:11px;text-transform:uppercase;letter-spacing:.12em;margin-top:4px}
.block{margin-top:26px;min-width:0;max-width:100%}.subagents{border:1px solid var(--line);border-radius:12px;padding:12px 16px}.subagents>summary{cursor:pointer;display:flex;flex-wrap:wrap;gap:6px 14px;align-items:baseline;list-style:none}.subagents>summary::-webkit-details-marker{display:none}.subagents>summary::before{content:"▸";color:var(--amber)}.subagents[open]>summary::before{content:"▾"}.subagents .sub{color:var(--dim);font-size:12px}.subagents .section-body{margin-top:14px}.subagents td:last-child{white-space:normal;min-width:180px}.subagents table{width:100%;table-layout:auto}.subagents td{white-space:normal;overflow-wrap:anywhere;vertical-align:top}.subagents .section-body{overflow-x:visible}.subagents .provider-history{margin-top:14px}.subagents .provider-history>summary{cursor:pointer;color:var(--dim);font-size:12px;padding:6px 0}
.block h3{font-size:15px;margin:0 0 12px;display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 12px}
.block h3 .sub{font-family:"Fragment Mono";font-size:10px;color:var(--dim);font-weight:400;letter-spacing:0}
.section-body{max-width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:thin;scrollbar-color:var(--amber2) var(--track-bg,#0a0b0e);border-radius:12px;outline:none}
.section-body:focus-visible{box-shadow:0 0 0 2px var(--bg),0 0 0 4px var(--amber2)}
table{width:100%;border-collapse:collapse;background:var(--panel);border:1px solid var(--line);border-radius:12px;overflow:hidden;font-family:"Fragment Mono",monospace;font-size:11px}
thead th{text-align:left;font-weight:500;color:var(--dim);font-size:11px;text-transform:uppercase;letter-spacing:.08em;
  padding:11px 14px;border-bottom:1px solid var(--line);background:var(--panel2)}
th.num,td.num{text-align:right;font-variant-numeric:tabular-nums}
tbody td{padding:9px 14px;border-bottom:1px solid var(--divider,rgba(35,38,47,.6));position:relative}
tbody tr:last-child td{border-bottom:none}
tbody tr{animation:rise .5s both;animation-delay:calc(var(--i)*22ms)}
tbody tr:hover td{background:rgba(255,180,84,.04)}
td.barcell{position:relative}
td.barcell .bar{position:absolute;left:0;top:0;bottom:0;background:linear-gradient(90deg,rgba(240,136,62,.22),rgba(255,180,84,.05));border-left:2px solid var(--amber2);z-index:0}
td .v{position:relative;z-index:1}
td.num .v{color:var(--ink)}
td.expand{cursor:pointer}
.caret{display:inline-block;color:var(--amber);margin-right:7px;transition:transform .15s;font-size:10px}
tr.has-drill.open .caret{transform:rotate(90deg)}
tr.has-drill:hover td{background:rgba(255,180,84,.06)}
tr.drill{display:none}tr.drill.open{display:table-row}
tr.drill td{padding:0;background:var(--inset,#0b0c10)}
.drillbox{padding:10px 14px 12px 30px;border-left:2px solid var(--amber2);margin:0 0 2px}
.dhead{color:var(--dim);font-size:10px;text-transform:uppercase;letter-spacing:.1em;margin-bottom:8px}
.drow{display:flex;align-items:baseline;gap:12px;padding:3px 0;border-bottom:1px solid var(--divider,rgba(35,38,47,.5))}
.drow:last-child{border-bottom:none}
.dcmd{flex:1;color:var(--secondary,#cfd3da);white-space:pre-wrap;word-break:break-word;font-size:12px}
.dn{color:var(--amber);flex:none;width:64px;text-align:right;font-variant-numeric:tabular-nums}
.dt{color:var(--dim);flex:none;width:90px;text-align:right;font-variant-numeric:tabular-nums}
footer{margin-top:48px;color:var(--dim);font-size:11px;border-top:1px solid var(--line);padding-top:18px;line-height:1.8}
footer b{color:var(--amber)}
@keyframes grow{from{width:0}}
@keyframes rise{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@media(max-width:900px){.overview{grid-template-columns:1fr}.report-hero{grid-template-columns:1fr}.head-total{text-align:left}}
@media(max-width:640px){
  .wrap{width:min(100% - 24px,1120px);padding-top:max(16px,env(safe-area-inset-top));padding-bottom:max(64px,env(safe-area-inset-bottom))}
  .topbar{display:grid;grid-template-columns:1fr auto;gap:12px 8px}.nav{grid-column:1/-1;grid-row:2;width:100%;margin:0;display:grid;grid-template-columns:repeat(3,1fr)}.nav a{display:grid;place-items:center;min-height:44px;padding:7px 5px;text-align:center}.top-actions{margin:0}.button,.tab{min-height:44px}.report-hero{padding-top:30px}.report-hero h1{font-size:clamp(34px,11vw,46px)}
  .section-body{margin-right:-12px;padding-right:12px;border-radius:12px 0 0 12px}.section-body table{width:max-content;min-width:100%}thead th,tbody td{padding-left:10px;padding-right:10px}
  td .account-identity{align-items:flex-start;flex-direction:column;gap:4px;min-width:140px}
  .drow{align-items:flex-start;flex-wrap:wrap;gap:4px 10px}.dcmd{flex-basis:100%}.dn,.dt{width:auto;text-align:left}
}
@media(max-width:760px){.subagents{padding:10px 12px}.subagents .section-body{margin-right:0;padding-right:0;border-radius:12px}.subagents table,.subagents thead,.subagents tbody,.subagents tr,.subagents td{display:block;width:100%;min-width:0}.subagents thead{position:absolute;left:-9999px}.subagents table{background:none;border:0}.subagents tr{border:1px solid var(--line);border-radius:10px;background:var(--panel);margin:0 0 10px;padding:6px 0}.subagents td{border:0;display:flex;justify-content:space-between;gap:12px;padding:4px 12px;text-align:right}.subagents td::before{content:attr(data-l);color:var(--dim);text-transform:uppercase;letter-spacing:.08em;font-size:10px;text-align:left;flex:none}.subagents td.barcell{font-weight:600;text-align:left;justify-content:flex-start}.subagents td.barcell::before{display:none}.subagents td:last-child{min-width:0}}
@media(prefers-reduced-motion:reduce){*,*:before,*:after{animation:none!important;transition:none!important}}

${THEME_CSS}
</style></head>
<body><div class="wrap">
<div class="topbar"><div class="brand"><b>spend</b>watch</div>${opts.limitsHref ? `<nav class="nav"><a href="${esc(opts.limitsHref)}">Capacity</a><a class="active" href="./spend.html">Spend detail</a><a href="${esc(opts.historyHref ?? "history.html")}">History</a></nav>` : ""}<div class="top-actions">${THEME_CONTROL_HTML}<button class="button" id="refresh">Refresh</button>${opts.limitsHref ? `<a class="button primary" href="${esc(opts.limitsHref)}#setup">Add account</a>` : ""}</div></div>
<section class="report-hero"><div><p class="eyebrow">Spend detail</p><h1>Understand where <span>usage goes.</span></h1><p class="hero-copy">Recorded token usage and API-equivalent cost estimates by machine, account, agent, tool, and project for ${esc(periodCopy)}.</p></div><div class="head-total"><div class="big">${fmtTok(totalTokens)} tokens</div><div class="exact">${totalTokens.toLocaleString("en-US")} recorded</div><div class="cost">${fmtUsd(total)} estimated</div><div class="meta">${sources.length} machine-agent source${sources.length === 1 ? "" : "s"} · since ${esc(sinceStr)} · generated ${esc(genStr)}</div></div></section>

<div class="overview">${collectionCoverage(sources, opts.captureRefs ?? {})}${accountCoverage(sources)}${overview}</div>

<div class="capture-coverage-slot">${coverageBanner(sources, opts.coverage, opts.artifactFileName)}</div>

<div class="tabs">${tabs}</div>
<div class="panels">${panels}</div>

<footer>
<b>tokens</b> are the exact input, output, cache read, and cache write counts reported by each request. <b>$</b> is the API-equivalent estimate from those same fields. Prices/MTok: Fable $10/$50, Opus $5/$25, Sonnet $3/$15, Haiku $1/$5, gpt-5 tier $1.25/$10 (Codex is largely subscription-billed). Cache: write 1.25×/2×, read 0.1×.<br>
<b>ctx $</b> estimates the cost a call's results impose on the rest of its session (result tokens × cache write + 0.1× reread per later request). <b>deep</b> commands = executable + subcommand / ssh remote — the build-a-CLI shortlist.
</footer>
</div>
<script>
let tabs=[],panels=[],refreshing=false;
const bindInteractions=()=>{tabs=[...document.querySelectorAll('.tab')];panels=[...document.querySelectorAll('.panel')];tabs.forEach(t=>t.addEventListener('click',()=>{const k=t.dataset.tab;tabs.forEach(x=>x.classList.toggle('active',x===t));panels.forEach(p=>p.classList.toggle('active',p.dataset.panel===k))}));document.querySelectorAll('tr.has-drill').forEach(row=>row.addEventListener('click',()=>{const drill=row.nextElementSibling;if(drill&&drill.classList.contains('drill')){row.classList.toggle('open');drill.classList.toggle('open')}}))};
const refreshButton=document.querySelector('#refresh');
const refreshValues=async()=>{if(refreshing)return;refreshing=true;refreshButton.setAttribute('aria-busy','true');refreshButton.textContent='Syncing';const active=document.querySelector('.tab.active')?.dataset.tab,expanded=new Map([...document.querySelectorAll('.panel')].map(panel=>[panel.dataset.panel,[...panel.querySelectorAll('tr.has-drill')].map((row,index)=>row.classList.contains('open')?index:-1).filter(index=>index>=0)]));try{const url=new URL(location.href);url.hash='';url.searchParams.set('_',Date.now().toString());const response=await fetch(url,{cache:'no-store',headers:{Accept:'text/html'}});if(!response.ok)throw new Error('HTTP '+response.status);const next=new DOMParser().parseFromString(await response.text(),'text/html');for(const selector of ['.report-hero','.overview','.capture-coverage-slot','.tabs','.panels']){const currentElement=document.querySelector(selector),nextElement=next.querySelector(selector);if(currentElement&&nextElement)currentElement.innerHTML=nextElement.innerHTML}bindInteractions();const selected=tabs.find(tab=>tab.dataset.tab===active)||tabs[0];if(selected)selected.click();for(const panel of panels){for(const index of expanded.get(panel.dataset.panel)||[]){const row=panel.querySelectorAll('tr.has-drill')[index];if(row){row.classList.add('open');const drill=row.nextElementSibling;if(drill&&drill.classList.contains('drill'))drill.classList.add('open')}}}refreshButton.textContent='Updated';refreshButton.title='Values updated without reloading the page'}catch(error){refreshButton.textContent='Retry';refreshButton.title='Value refresh failed: '+String(error)}finally{refreshing=false;refreshButton.removeAttribute('aria-busy')}};
refreshButton.addEventListener('click',refreshValues);bindInteractions();
</script>
</body></html>`;
}
