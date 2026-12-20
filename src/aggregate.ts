// Folds parse events into per-tool / per-prompt / per-model / per-project spend.
import type { Event, GatewayMark } from "./parse";
import type { Period } from "./periods";
import { contextCost, estTokens, usagePriceFor, usageCost, type Usage } from "./pricing";
import { mergeProjectRows } from "./projects";
import {TokenDayAccumulator, type TokenDays} from "./token-days";
import { homedir } from "node:os";
import { SubagentAccumulator, type AgentTag, type SubagentUsage } from "./subagents";
import { join } from "node:path";
import { isLocalQwenModel, LOCAL_QWEN_ACCOUNT } from "./local-qwen-model";
import { claudeAccountIn } from "./sources";
import { CODEX_ACCOUNT_ATTRIBUTION_VERSION, type AccountAttribution, type AccountAttributionBasis, type CodexAccountAttributor } from "./codex-account-attribution";
import { ProviderUsageAccumulator, type ProviderUsage } from "./provider-usage-report";

/** All tokens of a call; -1 for none, so any usage beats a missing one. */
const tokensOf = (usage?: Usage): number => usage ? usage.input + usage.output + usage.cacheRead + usage.cache5m + usage.cache1h : -1;

interface StreamState {
  fileKey: string;
  project: string;
  source: string;
  account: string;
  accountBasis: AccountAttributionBasis;
  codexAttributor?: CodexAccountAttributor;
  sessionId: string;
  sidechain: boolean;
  model?: string;
  observed: number; // calls as the agent counted them, repeats included
  routed: Set<string>; // gateway-routed calls this read billed through the ledger; ids, because the ledger is re-read in watch
  nCalls: number;
  callIdx: Map<string, number>; // requestId -> 0-based call index
  currentPromptKey?: string;
  toolUse: Map<string, { name: string; argChars: number; idx: number; promptKey?: string; sub?: string; deep?: string; detail?: string }>;
  results: Array<{ name: string; tokens: number; idx: number; promptKey?: string; sub?: string; deep?: string; detail?: string; error?: boolean; exit?: number }>;
  usage: Map<string, { agent?: AgentTag; model?: string; modelProvider?: string; usage: Usage; costUsd?: number; unpriced?: boolean; promptKey?: string; lastTs: number; gateway?: GatewayMark; accountAttribution?: AccountAttribution; copied?: true }>;
  firstUserText?: string;
}

export interface SampleRow {
  detail: string;
  count: number;
  resultTok: number;
}
export interface ToolRow {
  name: string;
  calls: number;
  argTok: number;
  resultTok: number;
  ctxCost: number;
  resultCalls: number; // calls that produced a result (denominator for err%)
  errCalls: number; // results flagged error / nonzero exit
  exit127: number; // command-not-found (agent guessing at a tool)
  samples?: SampleRow[]; // top distinct invocations (drill-down)
}
export interface TargetRow {
  command: string;
  calls: number;
  ctxCost: number;
  errPct: number;
  reason: string;
  score: number;
}
export interface AccountRow {
  account: string;
  tokens: number;
  cost: number;
  calls: number;
  sessions: number;
}
export interface PromptRow {
  key: string;
  text: string;
  project: string;
  tokens: number;
  cost: number;
  toolCalls: number;
  outTok: number;
  ts: number;
}
export interface ModelRow {
  model: string;
  calls: number;
  inTok: number;
  outTok: number;
  cacheReadTok: number;
  cacheWriteTok: number;
  cost: number;
  /** Calls of this model no dated rate covers; their cost shows as `unavailable`, like OpenRouter's unpriced rows. */
  unpricedCalls?: number;
}
/**
 * A gateway-marked call a Codex or Claude report billed itself because no ledger on its Mac held the row: everything
 * needed to take it back out of the report's totals and rows, and nothing about its content. See gateway-settle.ts.
 */
export interface UnconfirmedCall {
  /** The gateway's request id without dashes: the part after the marker, of either family, on the call's id. */
  id: string;
  ts: number;
  model: string;
  account: string;
  project: string;
  tokens: number;
  inTok: number;
  outTok: number;
  cacheReadTok: number;
  cacheWriteTok: number;
  cost: number;
  /** Set when the call ran in a subagent, so settling it elsewhere can take it out of the subagent projection. */
  agent?: AgentTag;
  /** Direct provider route carried by the exact call; absent on older archives. */
  provider?: string;
  /** False means this direct provider call had no dated catalog rate. */
  priceKnown?: boolean;
}
export interface ReportPeriod {
  key: string;
  label: string;
  from: number;
  to: number;
  month: boolean;
}
export interface Report {
  /** Count-only day/model buckets; older exports legitimately lack them. */
  tokenDays?: TokenDays;
  /** Optional provider-route projection of these exact machine calls. */
  providerUsage?: ProviderUsage[];
  /** How much of this report ran in subagents, by role and by agent; a projection of calls already counted. */
  subagents?: SubagentUsage;
  /** Stable for one installation; changes when the machine starts with fresh history. */
  installationId?: string;
  /** Explicitly verified restored history; aliases one prior installation of this source. */
  restoredFromInstallationId?: string;
  /** Overlapping restored snapshots are representative; an exact historical union is unavailable. */
  lineageWarning?: string;
  /**
   * Render-only: this archived month is protected by a historical-coverage guard and the latest scan differs.
   * Attached when a page is rendered, never archived, and never merged into the totals above. See report-coverage.ts.
   */
  captureCoverage?: import("./report-coverage").CaptureCoverage;
  /** Window this report covers. Absent on reports written before periods existed. */
  period?: ReportPeriod;
  totalTokens: number;
  totalCost: number;
  apiCalls: number;
  /** Calls as the agent counted them. Absent on reports written before this existed. */
  observedCalls?: number;
  /**
   * Gateway-routed calls whose bill this report assigned through the gateway ledger: for Codex, the rollout
   * copies it dropped because a ledger row bills them; for Claude and Copilot, the ledger rows it counted.
   * The archive never lets a read that routed fewer calls replace one that routed more. Absent when none.
   */
  routedCalls?: number;
  /**
   * True when this Mac's gateway ledger was read for this report, so the routed turns it holds were counted from
   * it once. The archive uses it to recognise the month the ledger takes over (see archive-ledger.ts).
   */
  ledger?: boolean;
  /**
   * Codex and Claude: gateway-marked calls this report billed because no ledger on this Mac held their row, typically
   * turns another Mac's gateway served. Where reports of several Macs meet, a call whose id a serving Mac's report
   * billed is taken out of this report, so it is counted once, on the serving Mac. Absent when none.
   */
  gatewayUnconfirmed?: UnconfirmedCall[];
  /** Claude and Copilot only: ids of the gateway-marked calls this report billed from this Mac's ledger. */
  gatewayBilled?: string[];
  sessions: number;
  tools: ToolRow[];
  bash: ToolRow[];
  deep: ToolRow[];
  targets: TargetRow[]; // ranked "what to automate" shortlist (cost × frequency × friction)
  prompts: PromptRow[];
  models: ModelRow[];
  projects: Array<{ project: string; tokens: number; cost: number }>;
  accounts: AccountRow[];
  /** How account labels were proven for calls in this report. */
  accountAttribution?: { version: number; configuredRoute: number; profile: number; unknown: number };
  source: string;
  sinceTs: number;
}

const claudeRouteAccounts = new Map<string, string>();

/**
 * A Claude model called through a Codex harness (`claude-primary/claude-sonnet-5-5`). The gateway's Claude provider
 * names its own auth directory (`~/.claude-<name>`), so the account signed in there owns the call. The label keeps the
 * route, so it never merges with a Codex account of the same person.
 */
function claudeRouteAccount(model: string | undefined): string | undefined {
  const route = /^claude-([A-Za-z0-9][A-Za-z0-9-]*)\//.exec(model ?? "")?.[1];
  if (!route) return undefined;
  let account = claudeRouteAccounts.get(route);
  if (!account) {
    const signedIn = claudeAccountIn(join(process.env.HOME ?? homedir(), `.claude-${route}`));
    account = `${signedIn} (claude-${route})`;
    claudeRouteAccounts.set(route, account);
  }
  return account;
}

export class Aggregator {
  private streams = new Map<string, StreamState>();
  private promptText = new Map<string, { text: string; project: string; ts: number }>();

  // Session files are found by mtime, so a file touched today can still contain
  // months of older turns. Without an event-level window a "last 30 days" total
  // silently swallowed everything those files ever recorded.
  //
  // `enforceWindow` is off when something upstream already routed the events —
  // MonthlyAggregator keeps a tool result with the call it answers, even when
  // the answer arrived after midnight on the first, and the timestamp filter
  // would otherwise throw that result away.
  constructor(private period?: Period, private enforceWindow = true) {}

  private outOfWindow(ts: number): boolean {
    if (!this.period || !this.enforceWindow || !ts) return false;
    return ts < this.period.from || ts >= this.period.to;
  }

  /** Forgets everything a file's stream folded, for a file whose events are a snapshot that replaces the last one. */
  reset(fileKey: string): void {
    this.streams.delete(fileKey);
  }

  stream(fileKey: string, project: string, source = "claude", account = "default", accountBasis: AccountAttributionBasis = "profile", codexAttributor?: CodexAccountAttributor): (e: Event) => void {
    let s = this.streams.get(fileKey);
    if (s && codexAttributor && s.codexAttributor !== codexAttributor) {
      codexAttributor.adoptReservations(s.codexAttributor);
      s.codexAttributor = codexAttributor;
    }
    if (!s) {
      s = {
        fileKey,
        project,
        source,
        account,
        accountBasis,
        codexAttributor,
        sessionId: "?",
        sidechain: fileKey.includes("agent-"),
        observed: 0,
        routed: new Set(),
        nCalls: 0,
        callIdx: new Map(),
        toolUse: new Map(),
        results: [],
        usage: new Map(),
      };
      this.streams.set(fileKey, s);
    }
    return (e: Event) => this.fold(s!, e);
  }

  private fold(s: StreamState, e: Event) {
    s.sessionId = e.sessionId;
    // `meta` carries the project and model for the whole file, so it is applied
    // whatever its timestamp; dropping it would strand in-window turns under "?".
    if (e.t !== "meta" && this.outOfWindow(e.ts)) return;
    switch (e.t) {
      case "meta": {
        if (e.project) s.project = e.project;
        if (e.model) s.model = e.model;
        return;
      }
      case "prompt": {
        if (e.sidechain || s.sidechain) {
          // Subagent task — synthesize a labelled prompt once per stream.
          if (!s.firstUserText) {
            s.firstUserText = e.text;
            const key = `${e.sessionId}:agent:${e.promptId}`;
            s.currentPromptKey = key;
            this.promptText.set(key, { text: `⑂ ${e.text}`, project: s.project, ts: e.ts });
          }
          break;
        }
        const key = `${e.sessionId}:${e.promptId}`;
        s.currentPromptKey = key;
        if (!this.promptText.has(key)) this.promptText.set(key, { text: e.text, project: s.project, ts: e.ts });
        break;
      }
      case "api": {
        s.model = e.model ?? s.model;
        if (!s.callIdx.has(e.requestId)) s.callIdx.set(e.requestId, s.nCalls++);
        // Streamed responses rewrite the same requestId with growing usage — keep latest.
        const prior = s.usage.get(e.requestId);
        const sameVector = prior && prior.model === e.model && prior.modelProvider === e.modelProvider && prior.lastTs === e.ts &&
          prior.usage.input === e.usage.input && prior.usage.output === e.usage.output && prior.usage.cacheRead === e.usage.cacheRead &&
          prior.usage.cache5m === e.usage.cache5m && prior.usage.cache1h === e.usage.cache1h;
        s.usage.set(e.requestId, {
          model: e.model, modelProvider: e.modelProvider, usage: e.usage, costUsd: e.costUsd, promptKey: s.currentPromptKey,
          lastTs: e.ts, gateway: e.gateway, ...(e.agent ? { agent: e.agent } : {}), ...(e.unpriced ? { unpriced: true } : {}), ...(e.copied ? { copied: true as const } : {}),
          // An event that names its own account (Antigravity, from the log of the process that made the call) wins;
          // otherwise a streamed rewrite keeps the account its first version had.
          ...(e.accountAttribution ? { accountAttribution: e.accountAttribution }
            : sameVector && prior?.accountAttribution ? { accountAttribution: prior.accountAttribution } : {}),
        });
        break;
      }
      case "tooluse": {
        const idx = s.callIdx.get(e.requestId) ?? s.nCalls;
        s.toolUse.set(e.id, { name: e.name, argChars: e.argChars, idx, promptKey: s.currentPromptKey, sub: e.sub, deep: e.deep, detail: e.detail });
        break;
      }
      case "observed": {
        s.observed++;
        return;
      }
      case "routed": {
        s.routed.add(e.id);
        return;
      }
      case "toolresult": {
        const tu = s.toolUse.get(e.id);
        if (tu) s.results.push({ name: tu.name, tokens: estTokens(e.chars), idx: tu.idx, promptKey: tu.promptKey, sub: tu.sub, deep: tu.deep, detail: tu.detail, error: e.error, exit: e.exit });
        break;
      }
    }
  }

  /**
   * Where a call that was copied is counted. Forking a Claude session copies its earlier lines into the new file,
   * request ids included, so one call can sit in many files; it belongs to the one that made it, or to one copy when
   * that file is gone: the fullest, since a copy can be cut short while the response streams.
   */
  private copiedCallOwners(): Map<string, StreamState> {
    const owners = new Map<string, StreamState>();
    for (const s of this.streams.values())
      for (const [requestId, u] of s.usage) {
        if (u.copied && tokensOf(u.usage) > tokensOf(owners.get(requestId)?.usage.get(requestId)?.usage)) owners.set(requestId, s);
      }
    if (!owners.size) return owners;
    for (const s of this.streams.values())
      for (const [requestId, u] of s.usage) if (!u.copied && owners.has(requestId)) owners.set(requestId, s);
    return owners;
  }

  report(topN = 15, accountFilter?: string): Report {
    const accountNeedle = accountFilter?.trim().toLowerCase();
    const includesAccount = (account: string): boolean => !accountNeedle || account.toLowerCase().includes(accountNeedle);
    const tokenDays = new TokenDayAccumulator();
    const providerUsage = new ProviderUsageAccumulator();
    const subagents = new SubagentAccumulator();
    const tools = new Map<string, ToolRow>();
    const bash = new Map<string, ToolRow>();
    const deep = new Map<string, ToolRow>();
    const sources = new Set<string>();
    const prompts = new Map<string, PromptRow>();
    const models = new Map<string, ModelRow>();
    const projects = new Map<string, { tokens: number; cost: number }>();
    const sessions = new Set<string>();
    const accounts = new Map<string, { tokens: number; cost: number; calls: number; sessions: Set<string> }>();
    // detail samples per (table, key): map key -> map detail -> {count, resultTok}
    const samp = { tools: new Map<string, Map<string, SampleRow>>(), bash: new Map<string, Map<string, SampleRow>>(), deep: new Map<string, Map<string, SampleRow>>() };
    const SAMP_CAP = 1500; // max distinct details per key (bounds memory)
    const bumpSample = (store: Map<string, Map<string, SampleRow>>, key: string, detail: string, count: number, resultTok: number) => {
      let m = store.get(key);
      if (!m) store.set(key, (m = new Map()));
      let row = m.get(detail);
      if (!row) {
        if (m.size >= SAMP_CAP) return; // keep existing; drop new rare details
        m.set(detail, (row = { detail, count: 0, resultTok: 0 }));
      }
      row.count += count;
      row.resultTok += resultTok;
    };
    let totalCost = 0;
    let totalTokens = 0;
    let apiCalls = 0;
    let observedCalls = 0;
    let routedCalls = 0;
    let sinceTs = Infinity;
    const gatewayUnconfirmed: UnconfirmedCall[] = [];
    const gatewayBilled: string[] = [];
    const attribution = { configuredRoute: 0, profile: 0, unknown: 0 };
    const owners = this.copiedCallOwners();

    for (const s of this.streams.values()) {
      const includedCallIndices = new Set<number>();
      // Calls of this stream counted in the session it was forked from, with the tools they ran.
      const elsewhere = new Set<number>();
      if (!accountNeedle) {
        // Streams from parsers that never emit `observed` (Claude, Grok, pi) still
        // know how many calls they folded, so fall back to those — and to the routed calls a
        // rollout handed to the ledger, which it made all the same (a ledger row is both).
        let routedOnly = 0;
        for (const id of s.routed) if (!s.usage.has(id)) routedOnly++;
        let copies = 0;
        if (owners.size) for (const [id, u] of s.usage) if (u.copied && owners.get(id) !== s) copies++;
        observedCalls += s.observed || s.usage.size - copies + routedOnly;
        routedCalls += s.routed.size;
        sessions.add(s.sessionId);
      }
      sources.add(s.source);
      for (const [requestId, u] of s.usage) {
        if (u.copied && owners.get(requestId) !== s) {
          elsewhere.add(s.callIdx.get(requestId)!);
          continue;
        }
        const gatewayRoute = u.modelProvider === "subscription_gateway";
        const configuredAlias = s.codexAttributor?.hasConfiguredAlias(u.model) ?? false;
        const resolved = u.accountAttribution ?? (s.source === "codex" && (gatewayRoute || configuredAlias)
          ? s.codexAttributor?.resolve(`${s.fileKey}\u0000${requestId}`, u.model, u.usage, u.lastTs, requestId, gatewayRoute)
          : undefined);
        if (resolved) u.accountAttribution = resolved;
        // A self-hosted model has no Codex account; counting it as an unknown one hides real unknowns.
        const selfHosted = !resolved && s.source === "codex" && isLocalQwenModel(u.model);
        const claudeRoute = !resolved && !selfHosted && s.source === "codex" ? claudeRouteAccount(u.model) : undefined;
        const account = resolved?.account ?? (selfHosted ? LOCAL_QWEN_ACCOUNT : claudeRoute ?? s.account);
        const basis = resolved?.basis ?? (selfHosted || claudeRoute ? "profile" : s.accountBasis);
        // Resolve every call before deciding whether it is displayed: an
        // unselected call still reserves its unique ledger row, so it cannot
        // be claimed by a selected neighbour with the same vector.
        if (!includesAccount(account)) continue;
        if (basis === "configured-route") attribution.configuredRoute++;
        else if (basis === "profile") attribution.profile++;
        else attribution.unknown++;
        let acc = accounts.get(account);
        if (!acc) accounts.set(account, (acc = { tokens: 0, cost: 0, calls: 0, sessions: new Set() }));
        acc.sessions.add(s.sessionId);
        sessions.add(s.sessionId);
        const callIndex = s.callIdx.get(requestId);
        if (callIndex !== undefined) includedCallIndices.add(callIndex);
        apiCalls++;
        const tokens = tokensOf(u.usage);
        const priceKnown = u.costUsd !== undefined || (!u.unpriced && !usagePriceFor(u.model, u.usage, u.modelProvider, u.lastTs).unknown);
        const cost = u.costUsd ?? (u.unpriced ? 0 : usageCost(u.model, u.usage, u.modelProvider, u.lastTs));
        totalTokens += tokens;
        totalCost += cost;
        acc.tokens += tokens;
        acc.cost += cost;
        acc.calls++;
        if (u.lastTs && u.lastTs < sinceTs) sinceTs = u.lastTs;
        const project = projects.get(s.project) ?? { tokens: 0, cost: 0 };
        project.tokens += tokens;
        project.cost += cost;
        projects.set(s.project, project);
        const mk = u.model ?? "unknown";
        tokenDays.add(u.lastTs, mk, tokens, account);
        providerUsage.add(u.modelProvider, u.lastTs, mk, tokens, cost, priceKnown);
        subagents.add(u.agent, s.sessionId, mk, tokens, cost);
        let m = models.get(mk);
        if (!m) models.set(mk, (m = { model: mk, calls: 0, inTok: 0, outTok: 0, cacheReadTok: 0, cacheWriteTok: 0, cost: 0 }));
        m.calls++;
        if (!priceKnown) m.unpricedCalls = (m.unpricedCalls ?? 0) + 1;
        m.inTok += u.usage.input;
        m.outTok += u.usage.output;
        m.cacheReadTok += u.usage.cacheRead;
        m.cacheWriteTok += u.usage.cache5m + u.usage.cache1h;
        m.cost += cost;
        if (u.gateway?.role === "billed") gatewayBilled.push(u.gateway.id);
        else if (u.gateway) gatewayUnconfirmed.push({
          id: u.gateway.id, ts: u.lastTs, model: mk, account, project: s.project, tokens, ...(u.agent ? { agent: u.agent } : {}),
          inTok: u.usage.input, outTok: u.usage.output, cacheReadTok: u.usage.cacheRead, cacheWriteTok: u.usage.cache5m + u.usage.cache1h, cost,
          ...(u.modelProvider ? { provider: u.modelProvider } : {}), ...(priceKnown ? {} : { priceKnown: false }),
        });
        if (u.promptKey) {
          const p = this.promptRow(prompts, u.promptKey);
          if (p) {
            p.tokens += tokens;
            p.cost += cost;
            p.outTok += u.usage.output;
          }
        }
      }
      if (accountNeedle) {
        // `observed` and `routed` events do not carry accounts. The selected,
        // deduplicated API calls are the only truthful denominator here.
        observedCalls += includedCallIndices.size;
      }
      for (const [, tu] of s.toolUse) {
        if (elsewhere.has(tu.idx)) continue;
        if (accountNeedle && !includedCallIndices.has(tu.idx)) continue;
        const targets: Array<[Map<string, ToolRow>, Map<string, Map<string, SampleRow>>, string]> = [[tools, samp.tools, tu.name]];
        if (tu.sub) targets.push([bash, samp.bash, tu.sub]);
        if (tu.deep) targets.push([deep, samp.deep, tu.deep]);
        for (const [map, store, key] of targets) {
          let t = map.get(key);
          if (!t) map.set(key, (t = { name: key, calls: 0, argTok: 0, resultTok: 0, ctxCost: 0, resultCalls: 0, errCalls: 0, exit127: 0 }));
          t.calls++;
          t.argTok += estTokens(tu.argChars);
          if (tu.detail) bumpSample(store, key, tu.detail, 1, 0);
        }
        if (tu.promptKey) {
          const p = this.promptRow(prompts, tu.promptKey);
          if (p) p.toolCalls++;
        }
      }
      for (const r of s.results) {
        if (elsewhere.has(r.idx)) continue;
        if (accountNeedle && !includedCallIndices.has(r.idx)) continue;
        const laterCalls = accountNeedle
          ? [...includedCallIndices].filter((index) => index > r.idx).length
          : s.nCalls - r.idx - 1;
        const cost = contextCost(r.tokens, s.model, laterCalls);
        const targets: Array<[Map<string, ToolRow>, Map<string, Map<string, SampleRow>>, string]> = [[tools, samp.tools, r.name]];
        if (r.sub) targets.push([bash, samp.bash, r.sub]);
        if (r.deep) targets.push([deep, samp.deep, r.deep]);
        for (const [map, store, key] of targets) {
          const t = map.get(key);
          if (!t) continue;
          t.resultTok += r.tokens;
          t.ctxCost += cost;
          t.resultCalls++;
          if (r.error) t.errCalls++;
          if (r.exit === 127) t.exit127++;
          if (r.detail) bumpSample(store, key, r.detail, 0, r.tokens);
        }
      }
    }

    // Attach top samples (by result tokens then count) to each row.
    const attach = (rows: Map<string, ToolRow>, store: Map<string, Map<string, SampleRow>>) => {
      for (const [key, t] of rows) {
        const m = store.get(key);
        if (!m) continue;
        t.samples = [...m.values()].sort((a, b) => b.resultTok - a.resultTok || b.count - a.count).slice(0, 40);
      }
    };
    attach(tools, samp.tools);
    attach(bash, samp.bash);
    attach(deep, samp.deep);

    // AUTOMATE shortlist: rank deep commands by cost × friction, then make sure
    // any "command not found" (exit 127 — the agent guessing) is surfaced even
    // if cheap. Frequency is already baked into ctxCost (more calls → more cost).
    const targetRows: TargetRow[] = [...deep.values()]
      .filter((t) => t.name.includes(" ")) // executable + subcommand only
      .map((t) => {
        const errPct = t.resultCalls ? t.errCalls / t.resultCalls : 0;
        // "agent guessing" only when command-not-found is a real share, not a one-off in a huge bucket
        const cnf = t.exit127 >= 2 && t.exit127 / Math.max(1, t.resultCalls) >= 0.1;
        const score = t.ctxCost * (1 + 2 * errPct) + (cnf ? 0.5 : 0);
        let reason: string;
        if (cnf) reason = `exit-127 ×${t.exit127} · agent guessing`;
        else if (errPct >= 0.5 && t.resultCalls >= 3) reason = `fails ${Math.round(errPct * 100)}% · flaky`;
        else if (errPct >= 0.15) reason = `flaky (${Math.round(errPct * 100)}% err)`;
        else if (t.calls >= 150) reason = "frequent + costly";
        else reason = "costly";
        return { command: t.name, calls: t.calls, ctxCost: t.ctxCost, errPct, reason, score, cnf };
      });
    targetRows.sort((a, b) => b.score - a.score);
    const top: TargetRow[] = targetRows.slice(0, 12).map(({ cnf, ...t }) => t);
    // ensure a few significant command-not-found offenders are visible even if low-cost
    for (const t of targetRows.filter((t) => t.cnf)) {
      if (top.length >= 16) break;
      const { cnf, ...row } = t;
      if (!top.some((x) => x.command === row.command)) top.push(row);
    }

    const by = <T>(arr: T[], f: (x: T) => number) => arr.sort((a, b) => f(b) - f(a));
    const providerUsageSnapshot = providerUsage.snapshot();
    const subagentSnapshot = subagents.snapshot();
    return {
      ...(this.period ? { period: { ...this.period } } : {}),
      tokenDays: tokenDays.snapshot(),
      ...(providerUsageSnapshot ? { providerUsage: providerUsageSnapshot } : {}),
      ...(subagentSnapshot ? { subagents: subagentSnapshot } : {}),
      totalTokens,
      totalCost,
      apiCalls,
      observedCalls,
      ...(routedCalls ? { routedCalls } : {}),
      ...(gatewayUnconfirmed.length ? { gatewayUnconfirmed } : {}),
      ...(gatewayBilled.length ? { gatewayBilled } : {}),
      sessions: sessions.size,
      tools: by([...tools.values()], (t) => t.ctxCost),
      bash: by([...bash.values()], (t) => t.ctxCost),
      deep: by([...deep.values()], (t) => t.ctxCost),
      targets: top,
      prompts: by([...prompts.values()], (p) => p.cost).slice(0, topN),
      models: by([...models.values()], (m) => m.cost),
      projects: mergeProjectRows([...projects.entries()].map(([project, usage]) => ({ project, ...usage }))),
      accounts: by([...accounts.entries()].map(([account, a]) => ({ account, tokens: a.tokens, cost: a.cost, calls: a.calls, sessions: a.sessions.size })), (a) => a.tokens),
      ...(apiCalls ? { accountAttribution: { version: CODEX_ACCOUNT_ATTRIBUTION_VERSION, ...attribution } } : {}),
      source: sources.size === 1 ? [...sources][0] : "all",
      sinceTs: sinceTs === Infinity ? 0 : sinceTs,
    };
  }

  private promptRow(map: Map<string, PromptRow>, key: string): PromptRow | undefined {
    let p = map.get(key);
    if (!p) {
      const meta = this.promptText.get(key);
      if (!meta) return undefined;
      map.set(key, (p = { key, text: meta.text, project: meta.project, tokens: 0, cost: 0, toolCalls: 0, outTok: 0, ts: meta.ts }));
    }
    return p;
  }
}
