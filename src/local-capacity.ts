import type { AgentSpendSummary, CodexLimitAccount, LocalQwenCapacity, LocalQwenFarm } from "./limits";

interface RawQwenCapacity {
  provider?: unknown;
  account?: unknown;
  usage?: {
    accountEmail?: unknown;
    loginMethod?: unknown;
    updatedAt?: unknown;
  };
  local?: {
    unlimited?: unknown;
    model?: unknown;
    ready?: unknown;
    detail?: unknown;
    farm?: unknown;
  };
  spend?: {
    recentUsd?: unknown;
    recentTokens?: unknown;
    recentHours?: unknown;
    monthUsd?: unknown;
    monthTokens?: unknown;
    monthDays?: unknown;
  };
  devices?: unknown;
  sourceDevice?: unknown;
}

interface LocalQwenSample {
  device: string;
  updatedAt?: string;
  updatedAtMs: number;
  model: string;
  ready?: boolean;
  detail?: string;
  spend?: AgentSpendSummary;
  farm?: LocalQwenFarm;
}

/** Releases before 20 December 2026 always sent this id, whatever the farm served. */
const DEFAULT_QWEN_MODEL = "qwen3.8-flash-next";
/** Machines report every 5 minutes; within this window another machine's reading counts as current. */
const MODEL_WINDOW_MS = 15 * 60_000;

function finiteNonNegative(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number >= 0 ? number : undefined;
}

function normalizedDevice(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
}

function devicesFor(value: RawQwenCapacity): string[] {
  const source = normalizedDevice(value.sourceDevice);
  if (source) return [source];
  const devices = Array.isArray(value.devices)
    ? value.devices.flatMap((device) => {
      const normalized = normalizedDevice(device);
      return normalized ? [normalized] : [];
    })
    : [];
  // Exporters attach sourceDevice. For older input, a single device can still
  // be attributed safely. A multi-device aggregate stays one sample rather
  // than being copied into each device's total.
  if (devices.length === 1) return devices;
  if (devices.length > 1) return [`combined:${[...new Set(devices)].sort().join("+")}`];
  return ["unknown"];
}

function normalizeSpend(value: RawQwenCapacity["spend"]): AgentSpendSummary | undefined {
  const recentTokens = finiteNonNegative(value?.recentTokens);
  const monthTokens = finiteNonNegative(value?.monthTokens);
  // A report with no token totals is a failed/partial read, not a zero-use
  // report. Keep the device visible but outside the measured aggregate.
  if (recentTokens === undefined || monthTokens === undefined) return undefined;
  return {
    // A self-hosted route has no provider fee. Only client-measured tokens are
    // accepted here; server counters would not identify the calling machine.
    recentUsd: 0,
    recentTokens,
    recentHours: finiteNonNegative(value?.recentHours) ?? 24,
    monthUsd: 0,
    monthTokens,
    monthDays: finiteNonNegative(value?.monthDays) ?? 30,
  };
}

/**
 * Validate one machine's farm reading. The figures are farm-global, so a
 * reading that names nothing is dropped whole rather than shown empty, and an
 * unparseable observation time gives the merge nothing to order by.
 */
function normalizeFarm(value: unknown): LocalQwenFarm | undefined {
  if (!value || typeof value !== "object") return undefined;
  const input = value as Record<string, unknown>;
  const slots = finiteNonNegative(input.slots);
  const running = finiteNonNegative(input.running);
  const waiting = finiteNonNegative(input.waiting);
  const streamTokensPerSecond = finiteNonNegative(input.streamTokensPerSecond);
  const reserveSlots = finiteNonNegative(input.reserveSlots);
  const observedAt = typeof input.observedAt === "string" && Number.isFinite(Date.parse(input.observedAt))
    ? input.observedAt
    : undefined;
  if (observedAt === undefined) return undefined;
  if (slots === undefined && running === undefined && waiting === undefined
    && streamTokensPerSecond === undefined && reserveSlots === undefined) return undefined;
  return {
    ...(slots !== undefined ? { slots } : {}),
    ...(running !== undefined ? { running } : {}),
    ...(waiting !== undefined ? { waiting } : {}),
    ...(streamTokensPerSecond !== undefined ? { streamTokensPerSecond } : {}),
    ...(reserveSlots !== undefined ? { reserveSlots } : {}),
    observedAt,
  };
}

function normalizeSample(value: unknown): LocalQwenSample[] {
  if (!value || typeof value !== "object") return [];
  const input = value as RawQwenCapacity;
  if (input.provider !== "qwen" || input.local?.unlimited !== true) return [];
  const email = input.usage?.accountEmail ?? input.account;
  if (email !== "Local Qwen") return [];

  const updatedAt = typeof input.usage?.updatedAt === "string"
    && Number.isFinite(Date.parse(input.usage.updatedAt))
    ? input.usage.updatedAt
    : undefined;
  const updatedAtMs = updatedAt ? Date.parse(updatedAt) : Number.NEGATIVE_INFINITY;
  const model = typeof input.local.model === "string" && input.local.model.trim()
    ? input.local.model.trim()
    : DEFAULT_QWEN_MODEL;
  const detail = typeof input.local.detail === "string" && input.local.detail.trim()
    ? input.local.detail.trim()
    : undefined;
  const spend = normalizeSpend(input.spend);
  const farm = normalizeFarm(input.local.farm);
  return devicesFor(input).map((device) => ({
    device,
    updatedAt,
    updatedAtMs,
    model,
    ready: typeof input.local.ready === "boolean" ? input.local.ready : undefined,
    detail,
    spend,
    farm,
  }));
}

/**
 * Qwen reports one local snapshot per caller. Keep the newest snapshot for
 * each caller before adding totals, so uploads/retries cannot inflate usage.
 */
export function normalizeLocalQwenCapacity(input: unknown[]): CodexLimitAccount | undefined {
  const newestByDevice = new Map<string, LocalQwenSample>();
  for (const item of input) {
    for (const sample of normalizeSample(item)) {
      const previous = newestByDevice.get(sample.device);
      if (!previous || sample.updatedAtMs >= previous.updatedAtMs) newestByDevice.set(sample.device, sample);
    }
  }
  const samples = [...newestByDevice.values()];
  if (!samples.length) return undefined;

  const byAge = [...samples].sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.device.localeCompare(b.device));
  const newest = byAge[0]!;
  // One machine on an older release must not rename the card each time it reports.
  const served = byAge.find((sample) => sample.model !== DEFAULT_QWEN_MODEL
    && newest.updatedAtMs - sample.updatedAtMs < MODEL_WINDOW_MS) ?? newest;
  // The farm figures describe the shared router, not one machine, so the
  // merge keeps the single newest reading across all samples and never sums.
  let farm: LocalQwenFarm | undefined;
  for (const sample of samples) {
    if (!sample.farm) continue;
    if (!farm || Date.parse(sample.farm.observedAt) > Date.parse(farm.observedAt)) farm = sample.farm;
  }
  const knownReadiness = samples.map((sample) => sample.ready);
  const measured = samples.filter((sample): sample is LocalQwenSample & { spend: AgentSpendSummary } => Boolean(sample.spend));
  const local: LocalQwenCapacity = {
    unlimited: true,
    model: served.model,
    ...(farm ? { farm } : {}),
    // Do not turn a partial/unknown check into "available". A true value
    // means every current caller sample explicitly observed readiness.
    ready: knownReadiness.every((ready) => ready === true)
      ? true
      : knownReadiness.some((ready) => ready === false)
        ? false
        : undefined,
    detail: newest.detail,
    measuredDevices: measured.map((sample) => sample.device).sort(),
    unmeasuredDevices: samples.filter((sample) => !sample.spend).map((sample) => sample.device).sort(),
  };
  return {
    provider: "qwen",
    name: "Local Qwen",
    email: "Local Qwen",
    plan: "Self-hosted",
    updatedAt: newest.updatedAt,
    devices: samples.map((sample) => sample.device).sort(),
    local,
    spend: measured.length ? {
      recentUsd: 0,
      recentTokens: measured.reduce((sum, sample) => sum + sample.spend.recentTokens, 0),
      recentHours: Math.max(...measured.map((sample) => sample.spend.recentHours)),
      monthUsd: 0,
      monthTokens: measured.reduce((sum, sample) => sum + sample.spend.monthTokens, 0),
      monthDays: Math.max(...measured.map((sample) => sample.spend.monthDays)),
    } : undefined,
  };
}
