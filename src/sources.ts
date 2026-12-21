// Registry of coding-agent transcript sources. Each knows where its logs live,
// how to find recent files, and which line parser + per-file context to use.
//
// Multi-account: a source can have several "roots" (directories), each tagged
// with an account label. Reports tag by account but sum per agent. Roots come
// from an optional config file (~/.config/spendwatch/config.json or
// $SPENDWATCH_CONFIG); otherwise the default per-agent dir is auto-detected and
// its account label resolved from local credentials (email).
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import type { Event } from "./parse";
import { newCodexCtx, parseCodexLine, settleRouted, type CodexCtx } from "./codex";
import { claudeGatewayWarning, type ClaudeCtx } from "./claude-routed";
import { carryLedger, claudeFile, gatewayWarning } from "./gateway-sources";
import { grokProjectFromDir, newGrokCtx, parseGrokLine } from "./grok";
import { collectGemini } from "./gemini";
import { collectAntigravity, defaultAntigravityHomes } from "./antigravity-usage";
import { newPiCtx, parsePiLine } from "./pi";
import { humanProject } from "./projects";
import { walkCodexJsonl } from "./scan";
import { assertSafeCodexCompressedRollout, codexRolloutSnapshot, CodexCompressedRolloutError } from "./codex-compressed-rollouts";
import { jobFailureLine } from "./job-log";
import { collectCopilot, defaultCopilotRoots } from "./copilot";
import { defaultMissionRoots, readMission } from "./mission";
import { defaultOpencodeRoots, readOpencode } from "./opencode-usage";
import { LEDGER_SOURCES, collectUsageLedger, defaultUsageLedger } from "./usage-ledger";
import { collectAppSpeech, defaultSpeechLedgerDir } from "./app-speech";
import { GatewayIndex, type GatewayLedger } from "./gateway";
import { collectClaudeSourceFiles } from "./claude-source-files";
import {
  defaultLocalQwenRoots,
  isLocalQwenWorkerRoot,
  parseFreeCodexLocalQwen,
  settleFreeCodexLocalQwen,
} from "./local-qwen-sources";
import { loadCodexAccountAttributor, UNKNOWN_CODEX_ACCOUNT, type AccountAttributionBasis, type CodexAccountAttributor } from "./codex-account-attribution";
import { selectCodexRolloutCopies } from "./codex-rollout-copies";
import { prepareLegacyForks } from "./codex-legacy-forks";
import { createCodexRolloutSemanticDominance } from "./codex-rollout-semantics";
import { claudeModelAliases, claudeProofRootDiscovery } from "./claude-proof-roots";

// Process-wide so a watch tick re-proves only rollouts whose bytes moved.
const codexSemanticDominance = createCodexRolloutSemanticDominance();

export interface SourceFile {
  path: string;
  key?: string;
  events?: () => Iterable<Event>;
  project: string;
  source: string;
  account: string;
  accountBasis?: AccountAttributionBasis;
  codexAttributor?: CodexAccountAttributor;
  parse: (line: string, ctx: any) => Iterable<Event>;
  ctx: any;
  /**
   * A duplicate proof uses this to get an isolated parser state. It must not reuse the live
   * reader context (or its gateway ledger), whose mutable claims would make the proof depend on
   * discovery order.
   */
  semanticCtx?: () => any;
  /** Identifies the parser/settler contract used to build duplicate manifests. */
  semanticKey?: string;
  /**
   * Watch mode discovers the same file again on every tick, with a new `ctx`. The reader keeps the first
   * one, because it holds what earlier lines taught the parser, and calls this to hand it whatever the
   * new discovery decided afresh (such as the reloaded gateway ledger).
   */
  renew?: (kept: any) => void;
  /**
   * Events a parser held back until something it waits for turns up (a Codex rollout's routed call waits for its
   * gateway ledger row). Asked on every poll, with `final` at the end of a read, when nothing may wait any longer.
   */
  settle?: (ctx: any, final: boolean) => Iterable<Event>;
  /**
   * For a file that yields all its events on every poll (they replace the last poll's, they are not appended to
   * them): what its events depend on. While it is unchanged the reader does not fold them again and reports no
   * change, so an idle `watch` tick does not redraw.
   */
  version?: () => string;
  /**
   * For a file that yields all its events on every poll and finds out what they depend on by reading them (a SQLite
   * store): one read gives both, so a poll reads the file once. It stands in for `version` and `events` together.
   * `undefined` says the file cannot be read now: nothing is folded and the next poll tries again.
   */
  snapshot?: () => { version: string; events: Iterable<Event> } | undefined;
}

export interface SkippedFile { path: string; reason: string }

export interface SourceStatus {
  id: string;
  present: boolean; // logs directory exists
  parseable: boolean; // we can read token usage from it
  /** Files skipped because they were unreadable, truncated or malformed; the rest still exports. */
  skipped?: SkippedFile[];
  /** Why a source reported nothing; shown only when it did not. */
  note?: string;
  /** How some of a source's calls were counted; shown whatever the source reported. Known once its files are read. */
  warning?: string;
  /** This Mac's gateway ledger was read for this source: its routed turns are counted from the ledger once. */
  ledger?: boolean;
  /**
   * Read so its rollouts can claim ledger rows, without reporting anything. The gateway's telemetry rows count
   * only once a rollout claims them, so `--agents claude` still needs the Codex rollouts it did not ask for.
   */
  claimOnly?: boolean;
  /**
   * Hands the kept parser state of a file this discovery did not find again whatever it decided afresh (the reloaded
   * gateway ledger), as `SourceFile.renew` does for a file it found.
   */
  carry?: (kept: any) => void;
  files: SourceFile[];
}

interface RootCfg {
  agent: string;
  path: string;
  account?: string;
  isolatedProof?: boolean;
}

function expand(p: string): string {
  return p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
}

// ---- config -----------------------------------------------------------------
function loadConfig(): RootCfg[] | null {
  const paths = [process.env.SPENDWATCH_CONFIG, join(homedir(), ".config", "spendwatch", "config.json"), join(homedir(), ".spendwatch.json")].filter(Boolean) as string[];
  for (const p of paths) {
    try {
      if (!existsSync(p)) continue;
      const j = JSON.parse(readFileSync(p, "utf8"));
      const roots = Array.isArray(j) ? j : j.roots;
      if (Array.isArray(roots) && roots.length) return roots.map((r: any) => ({ agent: String(r.agent), path: expand(String(r.path)), account: r.account ? String(r.account) : undefined }));
    } catch {}
  }
  return null;
}

// ---- account detection ------------------------------------------------------
// How an account email is displayed everywhere it is read, so a configured mapping and a login file
// never disagree about the same address.
export function shortEmail(email?: string): string | undefined {
  if (!email) return undefined;
  return email; // keep full email — it's the user's own, and disambiguates orgs
}

// Claude account: <home>/.claude.json (or <root>/../.claude.json) → oauthAccount.emailAddress
// Exported for the gateway ledger, whose Claude rows belong to the same account.
export function claudeAccount(projectsDir = join(homedir(), ".claude", "projects")): string {
  // Names the account outright, as `SPENDWATCH_COPILOT_ACCOUNT` does for Copilot (the tests use both, to read no real login).
  if (process.env.SPENDWATCH_CLAUDE_ACCOUNT) return process.env.SPENDWATCH_CLAUDE_ACCOUNT;
  const candidates = [join(homedir(), ".claude.json"), join(dirname(dirname(projectsDir)), ".claude.json"), join(dirname(projectsDir) + ".json")];
  for (const c of candidates) {
    try {
      if (!existsSync(c)) continue;
      const j = JSON.parse(readFileSync(c, "utf8"));
      const e = shortEmail(j?.oauthAccount?.emailAddress);
      if (e) return e;
    } catch {}
  }
  return "default";
}

/**
 * The Claude account that signed in under one `CLAUDE_CONFIG_DIR`, which keeps its `.claude.json` inside it.
 * A directory with no signed-in account is named by the directory itself: it must never be mistaken for the
 * default account, whose turns are billed elsewhere.
 */
export function claudeAccountIn(configDir: string): string {
  try {
    const e = shortEmail(JSON.parse(readFileSync(join(configDir, ".claude.json"), "utf8"))?.oauthAccount?.emailAddress);
    if (e) return e;
  } catch {}
  return basename(configDir) || "default";
}

// Codex profile label: ~/.codex → "main", ~/.codex-tertiary → "tertiary".
// Two homes can hold the same account, so the profile is what disambiguates them.
function codexProfile(sessionsDir: string): string {
  const home = basename(dirname(sessionsDir));
  if (home === ".codex") return "main";
  return home.startsWith(".codex-") ? home.slice(".codex-".length) : home;
}

// Codex auth claims: <root>/../auth.json → tokens.id_token JWT.
export function codexClaims(sessionsDir: string): { email?: string; plan?: string } {
  const auth = join(dirname(sessionsDir), "auth.json");
  try {
    if (!existsSync(auth)) return {};
    const j = JSON.parse(readFileSync(auth, "utf8"));
    const tok = j?.tokens?.id_token;
    if (typeof tok !== "string") return {};
    const part = tok.split(".")[1];
    if (!part) return {};
    const json = JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    const plan = json?.["https://api.openai.com/auth"]?.chatgpt_plan_type;
    return { email: shortEmail(json?.email), plan: typeof plan === "string" ? plan : undefined };
  } catch {
    return {};
  }
}

// A free ChatGPT plan has no subscription spend to report, so its sessions are
// noise in a $ leaderboard. Set SPENDWATCH_INCLUDE_FREE=1 to keep them.
function isFreeCodexHome(sessionsDir: string): boolean {
  if (process.env.SPENDWATCH_INCLUDE_FREE === "1") return false;
  return codexClaims(sessionsDir).plan === "free";
}

// Codex account: email tagged with the profile home it was read from, e.g.
// "alex@example.com (secondary)".
// The owner can state which account the default home always used (`~/.config/spendwatch/default-codex-account.json`,
// `{"account":"name@example.com"}`). The login file cannot prove history, but the owner can.
function ownerDefaultCodexAccount(): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(process.env.SPENDWATCH_DEFAULT_CODEX_ACCOUNT_FILE ?? join(process.env.HOME ?? "", ".config/spendwatch/default-codex-account.json"), "utf8"));
    return typeof raw?.account === "string" && raw.account.trim() ? raw.account.trim() : undefined;
  } catch { return undefined; }
}

function codexAccount(sessionsDir: string): { account: string; basis: AccountAttributionBasis } {
  const profile = codexProfile(sessionsDir);
  const { email } = codexClaims(sessionsDir);
  // The default home is continuously overwritten by Codex login. Its current
  // credential cannot prove historical calls, whereas a named profile is an
  // explicit local route and remains useful fallback evidence.
  if (profile === "main") {
    const owner = ownerDefaultCodexAccount();
    return owner ? { account: owner, basis: "profile" } : { account: UNKNOWN_CODEX_ACCOUNT, basis: "unknown" };
  }
  return { account: email ? `${email} (${profile})` : profile, basis: "profile" };
}

// Grok profile label: ~/.grok → "main", ~/.grok-work → "work". Mirrors Codex so
// two homes holding the same account stay distinguishable.
function grokProfile(sessionsDir: string): string {
  const home = basename(dirname(sessionsDir));
  if (home === ".grok") return "main";
  return home.startsWith(".grok-") ? home.slice(".grok-".length) : home;
}

// Grok account: <root>/../auth.json is keyed by auth scope; each entry carries a
// plain email. Tagged with the profile home, e.g. "me@example.com (main)".
function grokAccount(sessionsDir: string): string {
  const profile = grokProfile(sessionsDir);
  const auth = join(dirname(sessionsDir), "auth.json");
  try {
    if (!existsSync(auth)) return profile;
    const j = JSON.parse(readFileSync(auth, "utf8"));
    for (const entry of Object.values(j ?? {})) {
      const e = shortEmail((entry as any)?.email);
      if (e) return `${e} (${profile})`;
    }
  } catch {}
  return profile;
}

function statSafe(path: string) {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

function mtimeOk(path: string, sinceMs: number): boolean {
  try {
    return statSync(path).mtimeMs >= sinceMs;
  } catch {
    return false;
  }
}
function safeReaddir(d: string): string[] {
  try {
    return readdirSync(d);
  } catch {
    return [];
  }
}

// Every "<home>/<dot><suffix>/<leaf>" profile directory, default home first,
// with symlinked duplicates collapsed to one root.
function profileRoots(home: string, agent: string, dot: string, leaf = "sessions"): RootCfg[] {
  const names = safeReaddir(home)
    .filter((name) => name === dot || name.startsWith(`${dot}-`))
    .sort((a, b) => (a === dot ? -1 : b === dot ? 1 : a.localeCompare(b)));
  const seen = new Set<string>();
  const roots: RootCfg[] = [];
  for (const name of names) {
    const path = join(home, name, leaf);
    if (!existsSync(path)) continue;
    let canonical: string;
    try {
      canonical = realpathSync(path);
    } catch {
      continue;
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    roots.push({ agent, path });
  }
  return roots;
}

function realpathKey(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

// A Claude Code profile directory that holds its own login: `CLAUDE_CONFIG_DIR=~/.claude-<name>`.
// The same shape `discoverClaudeProfiles` in claude-capacity.ts accepts, so the two never disagree
// about which directories are profiles and which are just files that start with `.claude`.
const CLAUDE_PROFILE = /^\.claude-[A-Za-z0-9][A-Za-z0-9-]*$/;

/**
 * The default Claude home plus every `~/.claude-<name>` profile, as Claude Code lays them out.
 *
 * A profile writes its transcripts under its own `projects` directory and keeps its sign-in at
 * `<profile>/.claude.json`, so each named root carries that profile's own account. It must: the
 * `claudeAccount(root)` fallback looks at `~/.claude.json` first, and would credit every profile's
 * turns to the default login. Symlinked profiles collapse to one root, as a Codex profile's does.
 */
export function defaultClaudeRoots(home = homedir()): RootCfg[] {
  const roots: RootCfg[] = [{ agent: "claude", path: join(home, ".claude", "projects") }];
  const seen = new Set<string>();
  const canonical = realpathKey(roots[0]!.path);
  if (canonical !== undefined) seen.add(canonical);
  for (const name of safeReaddir(home).filter((entry) => CLAUDE_PROFILE.test(entry)).sort()) {
    const profileHome = join(home, name);
    if (!statSafe(profileHome)?.isDirectory()) continue;
    const projects = join(profileHome, "projects");
    if (!existsSync(projects)) continue;
    const real = realpathKey(projects);
    // A profile whose `projects` is a link at the default home, or at a sibling profile, is the
    // same transcripts twice: read them once. A path that resolves to nothing is not scannable.
    if (real === undefined || seen.has(real)) continue;
    seen.add(real);
    // The login is read where the transcripts really live, which is `profileHome` unless its
    // `projects` is a link into another home: a borrowed directory is still billed to whoever owns it.
    roots.push({ agent: "claude", path: projects, account: claudeAccountIn(dirname(real)) });
  }
  return roots;
}

export function defaultCodexRoots(home = homedir()): RootCfg[] {
  // Codex moves a rollout to `archived_sessions` instead of deleting it. Keep
  // every profile's live and archive roots, including homes retained only as an
  // archive; `discover` verifies duplicate basename prefixes before selecting.
  const qwenLive = defaultLocalQwenRoots(home).map((root) => ({ agent: "codex", ...root }));
  const codexLive = profileRoots(home, "codex", ".codex");
  const codexArchived = profileRoots(home, "codex", ".codex", "archived_sessions");
  const live = [...codexLive, ...qwenLive];
  // A worker refresh may retain only archived rollouts for an older generation.
  // Those homes have no live `sessions` directory, so add them separately.
  const qwenArchived = defaultLocalQwenRoots(home, "archived_sessions").map((root) => ({ agent: "codex", ...root }));
  // Wieldr's own agent homes. Its missions leave no session file there, so these are sessions nothing else records.
  const agents = join(home, ".config", "mission-runtime", "agents");
  const wieldr = safeReaddir(agents).filter((name) => name.startsWith("codex-")).sort()
    .flatMap((name) => ["sessions", "archived_sessions"].map((leaf) => ({ agent: "codex", path: join(agents, name, leaf) })));
  const seen = new Set<string>();
  return [...live, ...codexArchived, ...qwenArchived, ...wieldr]
    .filter((root) => {
      if (!existsSync(root.path)) return false;
      const canonical = realpathKey(root.path);
      if (!canonical || seen.has(canonical)) return false;
      seen.add(canonical);
      return true;
    });
}

export function defaultGrokRoots(home = homedir()): RootCfg[] {
  return profileRoots(home, "grok", ".grok");
}

// pi keeps sessions under ~/.pi/agent/sessions (or $PI_CODING_AGENT_DIR/sessions);
// its fork oh-my-pi uses the same layout under ~/.omp.
export function defaultPiRoots(home = homedir()): RootCfg[] {
  const dir = process.env.PI_CODING_AGENT_DIR;
  return [{ agent: "pi", path: dir ? join(expand(dir), "sessions") : join(home, ".pi", "agent", "sessions") }];
}

export function defaultOmpRoots(home = homedir()): RootCfg[] {
  return [{ agent: "omp", path: join(home, ".omp", "agent", "sessions") }];
}

// ---- per-agent collectors ---------------------------------------------------
function collectClaude(dir: string, account: string, sinceMs: number, project?: string, gateway?: GatewayLedger, aliases?: ReadonlyMap<string, string>, isolatedProof = false): SourceFile[] {
  const files = collectClaudeSourceFiles(dir, account || claudeAccount(dir), sinceMs, project, gateway, aliases, isolatedProof);
  if (isolatedProof) for (const file of files) file.accountBasis = "unknown";
  return files;
}

function collectCodex(dir: string, account: string, sinceMs: number, gateway?: GatewayLedger, localQwenOnly = false, codexAttributor?: CodexAccountAttributor, skipped: SkippedFile[] = []): SourceFile[] {
  const files: SourceFile[] = [];
  if (!existsSync(dir)) return files;
  const fallback = account ? { account, basis: "configured-route" as const } :
    (localQwenOnly || isLocalQwenWorkerRoot(dir) ? { account: "Local Qwen", basis: "profile" as const } : codexAccount(dir));
  for (const sourcePath of walkCodexJsonl(dir)) {
    if (!sourcePath.includes("rollout-")) continue;
    let path: string;
    try {
      // A dangling or retargeted compressed link must not disappear through an
      // mtime check before the adapter can reject it.
      assertSafeCodexCompressedRollout(sourcePath);
      // Filter the native archive before decoding. A temp snapshot must never
      // make an old source file look current.
      if (!mtimeOk(sourcePath, sinceMs)) continue;
      path = codexRolloutSnapshot(sourcePath);
    } catch (error) {
      // The decoder, the cache and its limits affect every archive: those still abort.
      if (error instanceof CodexCompressedRolloutError && error.scope === "environment") throw error;
      // One unreadable, truncated or malformed rollout must not abort the
      // whole export: skip it, count it, log it, and keep the rest. Skipping
      // only drops this file's calls, and the archive's fuller-read rule
      // (spend-report-archive.ts) refuses a month whose observed_calls fell, so
      // the stored totals are never lowered (see docs/codex-compressed-rollouts.md).
      skipped.push({ path: sourcePath, reason: error instanceof Error ? error.message : String(error) });
      console.error(jobFailureLine({ provider: "codex", step: `read rollout file ${basename(sourcePath)}`, error }));
      continue;
    }
    const ctx = newCodexCtx(gateway);
    let renewed = false;
    // A rollout keeps its identity when Codex moves it into archived_sessions, so a watching reader carries on
    // from its offset instead of reading the file again as a new one.
    files.push({ path, key: `codex:${basename(path)}`, project: "?", source: "codex", account: fallback.account, accountBasis: fallback.basis,
      ...(localQwenOnly ? {} : { codexAttributor }),
      parse: localQwenOnly ? parseFreeCodexLocalQwen : parseCodexLine, ctx,
      semanticCtx: () => newCodexCtx(),
      semanticKey: localQwenOnly ? "free-local-qwen-v1" : "codex-v1",
      settle: (kept: CodexCtx, final: boolean) => localQwenOnly
        ? settleFreeCodexLocalQwen(kept, final)
        : settleRouted(kept, final),
      renew: (kept: CodexCtx) => {
        // Once per discovery: what the kept state decided since is already known to this ledger.
        if (renewed) return;
        renewed = true;
        carryLedger(kept, ctx.gateway);
      } });
  }
  return files;
}

// Grok lays sessions out as <root>/<percent-encoded cwd>/<session id>/updates.jsonl.
// The cwd is in the directory name, so the project is known before parsing.
function collectGrok(dir: string, account: string, sinceMs: number, project?: string): SourceFile[] {
  const files: SourceFile[] = [];
  if (!existsSync(dir)) return files;
  const acct = account || grokAccount(dir);
  for (const encoded of safeReaddir(dir)) {
    const cwdDir = join(dir, encoded);
    if (!statSafe(cwdDir)?.isDirectory()) continue;
    const projectName = grokProjectFromDir(encoded);
    if (project && !projectName.toLowerCase().includes(project.toLowerCase())) continue;
    for (const session of safeReaddir(cwdDir)) {
      const path = join(cwdDir, session, "updates.jsonl");
      if (!existsSync(path) || !mtimeOk(path, sinceMs)) continue;
      files.push({ path, project: projectName, source: "grok", account: acct, parse: parseGrokLine, ctx: newGrokCtx() });
    }
  }
  return files;
}

// pi and oh-my-pi lay sessions out as <root>/<encoded cwd>/<timestamp>_<id>.jsonl.
// The encoding is lossy (every separator becomes "-"), so the project comes
// from the cwd in the session header instead, as with Codex.
function collectPi(dir: string, agent: "pi" | "omp", account: string, sinceMs: number): SourceFile[] {
  const files: SourceFile[] = [];
  if (!existsSync(dir)) return files;
  for (const encoded of safeReaddir(dir)) {
    const cwdDir = join(dir, encoded);
    if (!statSafe(cwdDir)?.isDirectory()) continue;
    for (const f of safeReaddir(cwdDir)) {
      if (!f.endsWith(".jsonl")) continue;
      const path = join(cwdDir, f);
      if (mtimeOk(path, sinceMs)) files.push({ path, project: "?", source: agent, account: account || "default", parse: parsePiLine, ctx: newPiCtx() });
    }
  }
  return files;
}

export function discover(opts: { sinceMs: number; project?: string; agents?: Set<string>; tolerateDivergentCopies?: boolean }): SourceStatus[] {
  const out: SourceStatus[] = [];
  const want = (id: string) => !opts.agents || opts.agents.has(id);
  const cfg = loadConfig();

  // Resolve roots per agent: config overrides defaults.
  const proofRoots = cfg ? undefined : claudeProofRootDiscovery();
  const claudeRoots: RootCfg[] = cfg ? cfg.filter((r) => r.agent === "claude") : [
    ...defaultClaudeRoots(),
    ...proofRoots!.roots.map((root) => ({ agent: "claude", ...root, isolatedProof: true })),
  ];
  const codexRoots: RootCfg[] = cfg ? cfg.filter((r) => r.agent === "codex") : defaultCodexRoots();
  const grokRoots: RootCfg[] = cfg ? cfg.filter((r) => r.agent === "grok") : defaultGrokRoots();

  // The gateway ledger is one read for the whole run: it answers claims for every
  // rollout and supplies the rows the subscriptions billed on their own.
  // With an explicit config, only a `gateway` root enables it — a config states
  // where logs live, and it may deliberately leave the gateway out.
  // Loaded even when this Mac has no ledger: a rollout's gateway-marked call that no ledger here vouches for is
  // then kept and labelled, never dropped (see codex.ts). `ledger` says whether a ledger was actually read.
  const gatewayRoot = cfg?.find((r) => r.agent === "gateway");
  const gatewayOn = process.env.SPENDWATCH_GATEWAY_SOURCE !== "off" && (cfg ? !!gatewayRoot : true);
  const gateway = gatewayOn ? GatewayIndex.load({ sinceMs: opts.sinceMs, stateDir: gatewayRoot?.path }) : undefined;
  // Attribution reads the same private gateway credential and ledger scope as
  // Codex itself. A Claude-only request or an explicit gateway opt-out must
  // not inspect either one.
  const codexAttributor = want("codex") && gatewayOn ? loadCodexAccountAttributor(opts.sinceMs, gatewayRoot?.path) : undefined;
  const ledger = !!gateway?.present;

  // A report must not depend on which agents were asked for: the ledger bills its `msg_gl_*` rows for Claude Code
  // calls, so when it holds any, the transcripts are still read when Claude was not asked for — for those claims
  // only, reporting nothing. Like the Codex claim-only status below, this is decided at discovery: a `watch
  // --agents copilot` started before this Mac's ledger holds a Messages row reads no Claude claims until restarted.
  if (want("claude") || gateway?.hasMessages()) {
    const aliases = claudeModelAliases();
    const files = claudeRoots.flatMap((r) => collectClaude(r.path, r.account ?? "", opts.sinceMs, opts.project, gateway, aliases, r.isolatedProof));
    const carry = gateway ? { carry: (kept: ClaudeCtx) => carryLedger(kept, gateway) } : {};
    if (!want("claude")) {
      // Transcripts only: the ledger's own rows are its reports, and a status that reports nothing has no warning either.
      out.push({ id: "claude", present: claudeRoots.some((r) => existsSync(r.path)), parseable: true, ledger, claimOnly: true, files, ...carry });
    } else {
      const rows = gateway?.files("claude") ?? [];
      const claude: SourceStatus = { id: "claude", present: claudeRoots.some((r) => existsSync(r.path)) || rows.length > 0, parseable: true, ledger, files: [...files, ...rows], ...carry,
        ...(proofRoots?.unavailable ? { warning: "some isolated Claude proof roots could not be safely scanned" } : {}) };
      // Asked after the transcripts have been read, because only the parser knows what a message recorded.
      if (gateway) Object.defineProperty(claude, "warning", {
        get: () => [proofRoots?.unavailable ? "some isolated Claude proof roots could not be safely scanned" : "", claudeGatewayWarning(files.map((f) => f.ctx as ClaudeCtx))].filter(Boolean).join("; ") || undefined,
        enumerable: true,
        configurable: true,
      });
      out.push(claude);
    }
  }

  // A report must not depend on which agents were asked for: the ledger's telemetry rows count only once a
  // rollout claims them, so the rollouts are still read, report nothing, when only their claims are needed.
  const claimOnly = !want("codex") && !!gateway?.hasClaimable();
  if (want("codex") || claimOnly) {
    // A profile home can be a copy-on-write clone of another (e.g. ~/.codex cloned
    // from ~/.codex-primary): same rollout under two real paths, so realpath dedupe
    // in defaultCodexRoots cannot catch it. Bill each rollout id only once, and
    // collect named profiles first so a shared rollout is credited to the real
    // account (primary/secondary) rather than the ~/.codex playground.
    // Opt-in only here: when byte-prefix selection diverges, a parsed-event dominance proof may
    // still pick one lossless copy (see codex-rollout-semantics.ts). Its manifest cache is process-
    // wide but keyed by file signature, separate from the strict comparison caches, so it neither
    // mixes with default-mode decisions nor survives a change to the file it describes.
    const isPlayground = (root: RootCfg) => basename(dirname(root.path)) === ".codex";
    const ordered = [...codexRoots].sort((a, b) => {
      const freeDifference = Number(isFreeCodexHome(a.path)) - Number(isFreeCodexHome(b.path));
      return freeDifference || Number(isPlayground(a)) - Number(isPlayground(b));
    });
    const skipped: SkippedFile[] = [];
    const legacy = prepareLegacyForks(ordered.flatMap((r, priority) => collectCodex(
      r.path,
      r.account ?? "",
      opts.sinceMs,
      gateway,
      isFreeCodexHome(r.path) || isLocalQwenWorkerRoot(r.path),
      codexAttributor,
      skipped,
    ).map((file) => ({ path: file.path, priority, value: file }))));
    const files = selectCodexRolloutCopies(legacy.copies, { semanticDominance: codexSemanticDominance, tolerateDivergent: opts.tolerateDivergentCopies });
    const routerRows = claimOnly ? [] : gateway?.files("openrouter") ?? [];
    const forkNote = legacy.summary.unlinked
      ? `${legacy.summary.unlinked} older subagent rollouts have no readable parent rollout, so copied parent turns in them may be counted twice`
      : undefined;
    const codex: SourceStatus = { id: "codex", present: codexRoots.some((r) => existsSync(r.path)) || routerRows.length > 0, parseable: true, ledger, ...(claimOnly ? { claimOnly } : {}), ...(skipped.length ? { skipped } : {}), files: [...files, ...routerRows],
      ...(forkNote ? { warning: forkNote } : {}),
      ...(gateway ? { carry: (kept: CodexCtx) => carryLedger(kept, gateway) } : {}) };
    // Asked after the rollouts have been read, because only the parser knows what a rollout recorded.
    if (gateway && !claimOnly) Object.defineProperty(codex, "warning", {
      get: () => [forkNote, gatewayWarning(files.map((f) => f.ctx as CodexCtx)), gateway.openRouterWarning()].filter(Boolean).join("; ") || undefined,
      enumerable: true,
      configurable: true,
    });
    out.push(codex);
  }

  if (want("grok")) {
    const files = grokRoots.flatMap((r) => collectGrok(r.path, r.account ?? "", opts.sinceMs, opts.project));
    out.push({ id: "grok", present: grokRoots.some((r) => existsSync(r.path)), parseable: true, files });
  }

  for (const agent of ["pi", "omp"] as const) {
    if (!want(agent)) continue;
    const roots: RootCfg[] = cfg ? cfg.filter((r) => r.agent === agent) : agent === "pi" ? defaultPiRoots() : defaultOmpRoots();
    const files = roots.flatMap((r) => collectPi(r.path, agent, r.account ?? "", opts.sinceMs));
    const present = roots.some((r) => existsSync(r.path));
    out.push({ id: agent, present, parseable: true, note: present ? undefined : "not installed", files });
  }

  // Current Copilot CLI persists per-request usage and reported charges in SQLite.
  if (want("copilot")) {
    const roots = cfg ? cfg.filter((r) => r.agent === "copilot") : defaultCopilotRoots().map((path) => ({ agent: "copilot", path, account: undefined }));
    const files = roots.flatMap((r) => collectCopilot(r.path, opts.sinceMs, r.account));
    const rows = gateway?.files("copilot") ?? [];
    const all = [...files, ...rows];
    const present = roots.some((r) => existsSync(r.path)) || rows.length > 0;
    out.push({ id: "copilot", present, parseable: all.length > 0, ledger, files: all,
      note: present && !all.length ? "no readable per-request usage for this period" : undefined });
  }

  // Mission Runtime keeps each attempt's own usage record in its authority store. Where that is PostgreSQL, the
  // collector writes the records to a ledger, which then stands for the SQLite store it was moved from.
  if (want("mission")) {
    const exported = defaultUsageLedger("mission");
    const roots: RootCfg[] = cfg ? cfg.filter((r) => r.agent === "mission")
      : (existsSync(exported) ? [exported] : defaultMissionRoots()).map((path) => ({ agent: "mission", path, account: undefined }));
    const reads = roots.map((r) => r.path.endsWith(".jsonl")
      ? { files: collectUsageLedger(r.path, "mission", opts.sinceMs, r.account, opts.project), unreadable: false }
      : readMission(r.path, opts.sinceMs, r.account, opts.project));
    const present = roots.some((r) => existsSync(r.path));
    const unreadable = reads.some((read) => read.unreadable);
    out.push({ id: "mission", present, parseable: present, files: reads.flatMap((read) => read.files),
      note: !present ? "not installed" : unreadable ? "store could not be read" : undefined });
  }

  // opencode keeps every session in one SQLite store, with the tokens of each call.
  if (want("opencode")) {
    const roots = cfg ? cfg.filter((r) => r.agent === "opencode") : defaultOpencodeRoots().map((path) => ({ agent: "opencode", path, account: undefined }));
    const reads = roots.map((r) => readOpencode(r.path, opts.sinceMs, r.account, opts.project));
    const present = roots.some((r) => existsSync(r.path));
    const unreadable = reads.some((read) => read.unreadable);
    out.push({ id: "opencode", present, parseable: present, files: reads.flatMap((read) => read.files),
      note: !present ? "not installed" : unreadable ? "store could not be read" : undefined });
  }

  // Agents and scripts without transcripts, each with its own ledger. One that is missing is left out of a default
  // report; asked for by name it says so instead of vanishing.
  for (const agent of LEDGER_SOURCES) {
    if (!want(agent)) continue;
    const path = cfg ? undefined : defaultUsageLedger(agent);
    const roots: RootCfg[] = cfg ? cfg.filter((r) => r.agent === agent)
      : path && (existsSync(path) || opts.agents?.has(agent)) ? [{ agent, path, account: undefined }] : [];
    if (roots.length > 0) {
      const files = roots.flatMap((r) => collectUsageLedger(r.path, agent, opts.sinceMs, r.account, opts.project));
      const present = roots.some((r) => existsSync(r.path));
      out.push({ id: agent, present, parseable: present, note: present ? undefined : "ledger file not found", files });
    } else if (opts.agents?.has(agent)) {
      out.push({ id: agent, present: false, parseable: false, note: `needs an ${agent} root in the config`, files: [] });
    }
  }

  // Threadvoice and the Wieldr server append a speech-usage.v1 ledger per month. Without a config file each is read
  // from its app's own default directory when that exists, so enabling it never needs a config file (a config file
  // with roots replaces every default, as for the other sources). Asked for by name without a ledger, each says so.
  for (const agent of ["threadvoice", "wieldr"] as const) {
    if (!want(agent)) continue;
    const fallback = cfg ? undefined : defaultSpeechLedgerDir(agent);
    const roots: RootCfg[] = cfg
      ? cfg.filter((r) => r.agent === agent)
      : fallback && (existsSync(fallback) || opts.agents?.has(agent)) ? [{ agent, path: fallback, account: undefined }] : [];
    if (roots.length > 0) {
      const files = roots.flatMap((r) => collectAppSpeech(r.path, opts.sinceMs, r.account, opts.project, agent));
      const present = roots.some((r) => existsSync(r.path));
      out.push({ id: agent, present, parseable: present, note: present ? undefined : "ledger directory not found", files });
    } else if (opts.agents?.has(agent)) {
      out.push({ id: agent, present: false, parseable: false, note: `needs a ${agent} root in the config`, files: [] });
    }
  }

  // Gemini CLI — its own sessions under ~/.gemini, plus the turns this Mac's gateway billed on a
  // `gemini-subscription` provider. A conversation the gateway ran is recorded in a disposable home
  // that is deleted with the session, so the ledger is the only record of those (see gemini.ts for
  // the routes). Antigravity (`agy`) stores are a separate source below, never folded into this one.
  if (want("gemini")) {
    const roots: RootCfg[] = cfg ? cfg.filter((r) => r.agent === "gemini") : [{ agent: "gemini", path: join(homedir(), ".gemini") }];
    const files = roots.flatMap((r) => collectGemini(r.path, r.account ?? "", opts.sinceMs));
    const rows = gateway?.files("gemini") ?? [];
    const all = [...files, ...rows];
    const present = roots.some((r) => existsSync(r.path)) || rows.length > 0;
    out.push({ id: "gemini", present, parseable: true, ledger, files: all,
      note: !present ? "not installed" : all.length ? undefined : "no readable sessions for this period" });
  }

  // Antigravity CLI (`agy`) — its own source, so a month holding both Gemini CLI and `agy` calls
  // archives as two stable labels (`gemini`, `antigravity`) instead of one unstable `all` that a
  // later read would store beside the earlier `:antigravity` row and double-count. Its stores live
  // beside the CLI's home and under per-instance T3 provider directories, so with no config they are
  // read from the defaults; a config owns this source outright (an `antigravity` root is read, and
  // naming only Gemini roots still disables the defaults, as before). Asking for `gemini` alone
  // still includes the default homes, as it did when the two shared one status.
  if (want("antigravity") || (want("gemini") && !cfg)) {
    const roots: RootCfg[] = cfg ? cfg.filter((r) => r.agent === "antigravity") : [];
    const files = cfg
      ? roots.flatMap((r) => collectAntigravity(r.path, r.account ?? "", opts.sinceMs))
      : defaultAntigravityHomes().flatMap((home) => collectAntigravity(home, "", opts.sinceMs));
    out.push({ id: "antigravity", present: cfg ? roots.some((r) => existsSync(r.path)) || files.length > 0 : files.length > 0,
      parseable: files.length > 0, ledger: false, files,
      note: files.length ? undefined : (cfg && !roots.length ? "needs an antigravity root in the config" : "no readable sessions for this period") });
  }

  return out;
}

/**
 * Rollouts must be read before the gateway ledger is, so every claim a transcript
 * can make is already taken when its gateway rows are folded. Reader order is
 * untouched; only the polling pass is reordered. Claude gets the same without help: its transcripts are the first files
 * of its status, ahead of the ledger rows that report the same calls, and Copilot is polled after Claude outright.
 */
export function pollOrder(statuses: SourceStatus[]): SourceStatus[] {
  return [...statuses].sort((a, b) => Number(a.id !== "codex") - Number(b.id !== "codex"));
}

