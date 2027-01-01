// Live capacity cards for providers that publish no quota window of their own.
//
// Local Qwen is self-hosted and unlimited. It needs no provider quota read, but its card still has to follow the machine's own usage closely, so a scheduler can refresh them as often as the
// quota-based providers. Every read is injected, which keeps this module testable without a network, a
// credential, or a transcript on disk.
//
// Cost: a report build scans the transcripts and the gateway ledger for its whole window whichever agent is asked
// for, so the 30-day window costs far more than the 1-day one. One build per window serves every provider, and
// the 30-day totals are cached for MONTH_TTL_MS, so a frequent schedule normally pays only for the 1-day window.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Report } from "./aggregate";
import { build, reportsFrom } from "./build";
import type { LocalQwenFarm } from "./limits";
import { CURRENT_LOCAL_MODEL, isLocalQwenModel } from "./local-qwen-model";
import { rollingDays } from "./periods";
import { collectorSetting } from "./collector-settings";
import { fetchFarmCapacity } from "./farm-capacity";
import { quotaFailureLine } from "./job-log";

export type LocalProvider = "qwen";
export const LOCAL_PROVIDERS: readonly LocalProvider[] = ["qwen"];

export interface CommandResult { code: number; stdout: string }

export interface LocalCapacityDeps {
  now: number;
  home: string;
  /** Every agent's report for the last `days` days. */
  reports(days: number): Report[];
  run(command: string, args: string[], env?: Record<string, string>): Promise<CommandResult>;
  which(name: string): string | null | undefined;
  exists(path: string): boolean;
  /** Extra file that marks a self-hosted Qwen client as configured on this machine. */
  qwenConfig?: string;
  /**
   * The farm router's `/v1/capacity` body, already parsed from JSON, or
   * undefined on any failure (no setting, no token file, network error,
   * non-200, bad JSON, a refused address). Injected so tests need no network,
   * and a failure only omits the farm figures.
   */
  farmCapacity?: () => Promise<unknown>;
  /**
   * Slots the routed scheduler keeps free for interactive use
   * (`sources.qwen.reserve_slots` from `routed status --json`), or undefined
   * when routed cannot answer. A nice-to-have read that must never fail the card.
   */
  farmReserve?: () => Promise<number | undefined>;
  /** Where the 30-day totals are kept between runs; without it every run reads the full month. */
  cache?: { read(): unknown; write(value: unknown): void };
}

const RECENT_DAYS = 1;
const MONTH_DAYS = 30;
/** How old the 30-day totals may be. The 1-day window is always read fresh. */
export const MONTH_TTL_MS = 30 * 60_000;
const COMMAND_TIMEOUT_MS = 15_000;
/**
 * The farm router's live capacity URL is the per-machine setting `SPENDWATCH_FARM_CAPACITY_URL`
 * (environment, else ~/.config/spendwatch/source.env). It is never hard-coded; see docs/quota-accuracy.md.
 */
export const FARM_CAPACITY_SETTING = "SPENDWATCH_FARM_CAPACITY_URL";
/** Bearer token for the farm router, per machine. Never logged, printed or stored. */
const FARM_TOKEN_FILE = ".local/state/dgx-qwen/token";
/** The farm line is a bonus on the card, so the card never waits past this. */
const FARM_TIMEOUT_MS = 5_000;
const FARM_RESERVE_TIMEOUT_MS = 3_000;
const QWEN_CONFIGS = [
  ".codex/spark-implementer.config.toml",
  "Library/Application Support/Claude-3p/qwen-worker/current/config.toml",
];

const number = (value: unknown): number => typeof value === "number" && Number.isFinite(value) ? value : 0;
const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/**
 * Validate one `/v1/capacity` body from the farm router. `running_requests`,
 * `waiting_requests` and the speed keys are omitted (never zero) when the
 * router has not measured them, so they stay absent here too. A body that
 * names no figure at all is not a reading.
 */
export function parseFarmCapacity(raw: unknown, observedAtFallback: string): LocalQwenFarm | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  const models = Array.isArray(value.models) ? value.models : [];
  let slots: number | undefined;
  for (const entry of models) {
    if (!entry || typeof entry !== "object") continue;
    slots = count((entry as Record<string, unknown>).max_concurrent_requests);
    if (slots !== undefined) break;
  }
  const running = count(value.running_requests);
  const waiting = count(value.waiting_requests);
  // Only the router's per-stream rate: the total generation rate is not a per-stream figure.
  const streamTokensPerSecond = count(value.stream_tokens_per_second);
  const observedAt = typeof value.observed_at === "number" && Number.isFinite(value.observed_at) && value.observed_at > 0
    ? new Date(value.observed_at * 1000).toISOString()
    : observedAtFallback;
  if (slots === undefined && running === undefined && waiting === undefined && streamTokensPerSecond === undefined) return undefined;
  return {
    ...(slots !== undefined ? { slots } : {}),
    ...(running !== undefined ? { running } : {}),
    ...(waiting !== undefined ? { waiting } : {}),
    ...(streamTokensPerSecond !== undefined ? { streamTokensPerSecond } : {}),
    observedAt,
  };
}

/** The model the farm serves now: the first id it lists. Later ids are aliases kept for older clients. */
export function servedModel(raw: unknown): string | undefined {
  const models = (raw as { models?: unknown } | undefined)?.models;
  const first = Array.isArray(models) ? models[0] as { id?: unknown } | undefined : undefined;
  return text(first?.id) || undefined;
}

function fileCache(path: string): NonNullable<LocalCapacityDeps["cache"]> {
  return {
    read: () => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; } },
    write: (value) => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const staged = `${path}.${process.pid}.tmp`;
      writeFileSync(staged, JSON.stringify(value), { mode: 0o600 });
      renameSync(staged, path);
    },
  };
}

export interface DefaultLocalCapacityOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Receives one stderr line when the farm line is skipped or refused. Defaults to stderr. */
  note?: (line: string) => void;
}

export function defaultLocalCapacityDeps(options: DefaultLocalCapacityOptions = {}): LocalCapacityDeps {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const writeNote = options.note ?? ((line: string) => process.stderr.write(`${line}\n`));
  const farmNote = (reason: string, message: string) => writeNote(quotaFailureLine("qwen", { reason, message }));
  const run: LocalCapacityDeps["run"] = async (command, args, extra) => {
    const child = Bun.spawn([command, ...args], {
      stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { ...process.env, ...extra },
    });
    const timer = setTimeout(() => child.kill(), COMMAND_TIMEOUT_MS);
    try {
      const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return { code, stdout };
    } finally { clearTimeout(timer); }
  };
  return {
    now: Date.now(),
    home,
    reports: (days) => {
      const options = { top: 1, tolerateDivergentCopies: true };
      return reportsFrom(build(options, [rollingDays(Date.now(), days)]), options);
    },
    run,
    which: (name) => Bun.which(name),
    exists: existsSync,
    qwenConfig: env.SPENDWATCH_QWEN_CONFIG,
    cache: fileCache(join(home, ".local/state/spendwatch/local-capacity.json")),
    farmCapacity: async () => {
      // No setting means no farm line, said once per run on stderr; the card itself is unaffected.
      const url = collectorSetting(FARM_CAPACITY_SETTING, { env, home });
      if (!url) {
        farmNote("farm skipped", `${FARM_CAPACITY_SETTING} is not set in the environment or in ~/.config/spendwatch/source.env; the Farm line is omitted.`);
        return undefined;
      }
      // The token stays inside this closure: it is never logged, printed or written anywhere.
      let token: string;
      try { token = readFileSync(join(home, FARM_TOKEN_FILE), "utf8").trim(); } catch { return undefined; }
      if (!token) return undefined;
      const result = await fetchFarmCapacity(url, token, FARM_TIMEOUT_MS);
      if (result.kind === "reading") return result.body;
      if (result.kind === "refused") farmNote("farm refused", result.reason);
      return undefined;
    },
    farmReserve: async () => {
      // A nice-to-have note: a missing, slow or broken `routed` leaves the farm reading untouched.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), FARM_RESERVE_TIMEOUT_MS);
      });
      (timer as unknown as { unref?: () => void } | undefined)?.unref?.();
      try {
        const result = await Promise.race([run("routed", ["status", "--json"]), deadline]);
        if (!result || result.code !== 0) return undefined;
        const sources = (JSON.parse(result.stdout) as Record<string, unknown>)?.sources as Record<string, unknown> | undefined;
        const qwen = sources?.qwen as Record<string, unknown> | undefined;
        return count(qwen?.reserve_slots);
      } catch { return undefined; } finally { clearTimeout(timer); }
    },
  };
}

function isoSeconds(now: number): string {
  return new Date(now).toISOString();
}

/** One farm reply: its figures and the model it serves. Empty when it could not be read. */
interface FarmReading { farm?: LocalQwenFarm; model?: string }

/** What the cards need from one report window. */
interface WindowTotals { qwenTokens: number }

/** Tokens one report set holds for the self-hosted model, whichever agent routed them. */
export function localQwenTokens(reports: Report[]): number {
  let total = 0;
  for (const report of reports) {
    for (const row of report.models ?? []) {
      if (!isLocalQwenModel(row.model)) continue;
      total += number(row.inTok) + number(row.outTok) + number(row.cacheReadTok) + number(row.cacheWriteTok);
    }
  }
  return total;
}

function totalsOf(reports: Report[]): WindowTotals {
  return { qwenTokens: localQwenTokens(reports) };
}

function cachedMonth(deps: LocalCapacityDeps): WindowTotals | undefined {
  let raw: unknown;
  try { raw = deps.cache?.read(); } catch { return undefined; }
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  const finite = (field: string): number | undefined =>
    typeof value[field] === "number" && Number.isFinite(value[field]) && (value[field] as number) >= 0 ? value[field] as number : undefined;
  const at = finite("at");
  const qwenTokens = finite("qwenTokens");
  // A sample from the future (a clock that moved back) is never trusted.
  if (at === undefined || at > deps.now || deps.now - at >= MONTH_TTL_MS) return undefined;
  if (qwenTokens === undefined) return undefined;
  return { qwenTokens };
}

/** Reads each window once however many providers ask for it, and the month from the cache while it is fresh. */
function windowLoader(deps: LocalCapacityDeps): (days: number) => WindowTotals {
  const memo = new Map<number, WindowTotals | Error>();
  return (days) => {
    let value = memo.get(days);
    if (!value) {
      try {
        if (days === MONTH_DAYS) {
          value = cachedMonth(deps);
          if (!value) {
            value = totalsOf(deps.reports(days));
            try { deps.cache?.write({ at: deps.now, ...value }); } catch {}
          }
        } else value = totalsOf(deps.reports(days));
      } catch (error) { value = error instanceof Error ? error : new Error(String(error)); }
      memo.set(days, value);
    }
    if (value instanceof Error) throw value;
    return value;
  };
}

/**
 * Reads the farm router once per run, however many rows the run produces.
 * Any failure — no token file, network error, non-200, bad JSON — simply
 * leaves the farm figures off the card.
 */
function farmLoader(deps: LocalCapacityDeps): () => Promise<FarmReading> {
  let pending: Promise<FarmReading> | undefined;
  return () => {
    if (!pending) {
      pending = (async () => {
        if (!deps.farmCapacity) return {};
        let body: unknown;
        try { body = await deps.farmCapacity(); } catch { return {}; }
        const farm = parseFarmCapacity(body, isoSeconds(deps.now));
        const model = servedModel(body);
        if (!farm) return { model };
        // The routed scheduler starts workers only while the reserve slots stay
        // free. The note is optional; its failure must not lose the reading.
        let reserveSlots: number | undefined;
        try { reserveSlots = await deps.farmReserve?.(); } catch {}
        return { model, farm: reserveSlots === undefined ? farm : { ...farm, reserveSlots } };
      })();
    }
    return pending;
  };
}

async function qwenRows(
  deps: LocalCapacityDeps,
  window: (days: number) => WindowTotals,
  loadFarm: () => Promise<FarmReading>,
): Promise<unknown[]> {
  const configured = [...QWEN_CONFIGS.map((path) => `${deps.home}/${path}`), ...(deps.qwenConfig ? [deps.qwenConfig] : [])]
    .some((path) => deps.exists(path));
  let recent: number | undefined;
  let month: number | undefined;
  try { recent = window(RECENT_DAYS).qwenTokens; } catch {}
  try { month = window(MONTH_DAYS).qwenTokens; } catch {}
  const observed = (recent ?? 0) > 0 || (month ?? 0) > 0;
  if (!configured && !observed) return [];
  const { farm, model } = await loadFarm();
  const measured = recent !== undefined && month !== undefined;
  const detail = !measured ? "Self-hosted Qwen usage report unavailable on this machine."
    : observed ? "Self-hosted Qwen usage recorded on this machine." : "Self-hosted Qwen configured on this machine.";
  return [{
    provider: "qwen",
    account: "Local Qwen",
    usage: { accountEmail: "Local Qwen", loginMethod: "self-hosted", updatedAt: isoSeconds(deps.now) },
    local: { unlimited: true, model: model ?? CURRENT_LOCAL_MODEL, detail, ...(farm ? { farm } : {}) },
    // Self-hosted tokens carry no money.
    ...(measured ? { spend: { recentUsd: 0, recentTokens: recent, recentHours: 24, monthUsd: 0, monthTokens: month, monthDays: MONTH_DAYS } } : {}),
  }];
}

/**
 * Capacity rows for the requested providers. One provider failing never hides the others; the caller learns
 * why through `onFailure`, so an empty result can be told from a failed read.
 */
export async function collectLocalCapacity(
  providers: readonly LocalProvider[] = LOCAL_PROVIDERS,
  deps: LocalCapacityDeps = defaultLocalCapacityDeps(),
  onFailure?: (provider: LocalProvider, message: string) => void,
): Promise<unknown[]> {
  const window = windowLoader(deps);
  const loadFarm = farmLoader(deps);
  const rows: unknown[] = [];
  for (const provider of providers) {
    try {
      rows.push(...await qwenRows(deps, window, loadFarm));
    } catch (error) {
      onFailure?.(provider, error instanceof Error ? error.message : String(error));
    }
  }
  return rows;
}
