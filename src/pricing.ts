import { loadOpenRouterPriceCache, type OpenRouterModelPrice, type OpenRouterPriceOverride } from "./openrouter-prices";

// Per-MTok USD prices. Cache multipliers: write 5m 1.25x, write 1h 2x, read 0.1x input price.
export interface ModelPrice {
  input: number;
  output: number;
  cachedInput?: number;
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  longContext?: ModelPrice;
  longContextThreshold?: number;
  /** OpenRouter's published cache for this exact slug was unavailable. */
  unknown?: true;
  /** Per-MTok estimate comes from a dated OpenRouter catalog snapshot. */
  estimate?: true;
  priceUpdatedAt?: string;
}

const PRICES: Array<[RegExp, ModelPrice]> = [
  // Anthropic (Claude Code)
  [/fable/, { input: 10, output: 50 }],
  [/opus/, { input: 5, output: 25 }],
  [/sonnet/, { input: 3, output: 15 }],
  [/haiku/, { input: 1, output: 5 }],
  // xAI (Grok CLI). Published list prices; the CLI's own reported per-turn cost
  // matches these ratios exactly. A request at or above the threshold is billed
  // at the higher rate for every token in it. xAI publishes no separate
  // cache-write price, so cache creation is billed at the input rate.
  [/grok-4\.6/, { input: 2, output: 6, cachedInput: 0.5, cacheWrite5m: 2, longContextThreshold: 200_000, longContext: { input: 4, output: 12, cachedInput: 1, cacheWrite5m: 4 } }],
  [/grok-4\.5/, { input: 2, output: 6, cachedInput: 0.3, cacheWrite5m: 2, longContextThreshold: 200_000, longContext: { input: 4, output: 12, cachedInput: 0.6, cacheWrite5m: 4 } }],
  [/grok-4\.3/, { input: 1.25, output: 2.5, cachedInput: 0.2, cacheWrite5m: 1.25, longContextThreshold: 200_000, longContext: { input: 2.5, output: 5, cachedInput: 0.4, cacheWrite5m: 2.5 } }],
  [/grok-build/, { input: 1, output: 2, cachedInput: 0.2, cacheWrite5m: 1, longContextThreshold: 200_000, longContext: { input: 2, output: 4, cachedInput: 0.4, cacheWrite5m: 2 } }],
  [/grok/, { input: 2, output: 6, cachedInput: 0.5, cacheWrite5m: 2, longContextThreshold: 200_000, longContext: { input: 4, output: 12, cachedInput: 1, cacheWrite5m: 4 } }],
  // OpenAI direct API standard pricing. Codex subscription usage remains an
  // estimate, but preserving the model ratios makes comparisons meaningful.
  // GPT-6 family, OpenAI API standard rates (developers.openai.com/api/docs/models, read 12 November 2026). Cache writes
  // are 1.25x input. A prompt over 272K input tokens is billed at 2x input and cache rates and 1.5x output.
  [/gpt-6(?:\.\d+)?-astra/, { input: 10, output: 50, cachedInput: 1, cacheWrite5m: 12.5, longContextThreshold: 272_000, longContext: { input: 20, output: 75, cachedInput: 2, cacheWrite5m: 25 } }],
  [/gpt-6(?:\.\d+)?-sol/, { input: 2, output: 10, cachedInput: 0.1, cacheWrite5m: 2.5, longContextThreshold: 272_000, longContext: { input: 4, output: 15, cachedInput: 0.2, cacheWrite5m: 5 } }],
  [/gpt-6(?:\.\d+)?-terra/, { input: 1, output: 5, cachedInput: 0.05, cacheWrite5m: 1.25, longContextThreshold: 272_000, longContext: { input: 2, output: 7.5, cachedInput: 0.1, cacheWrite5m: 2.5 } }],
  [/gpt-6(?:\.\d+)?-luna/, { input: 0.1, output: 0.5, cachedInput: 0.01, cacheWrite5m: 0.125, longContextThreshold: 272_000, longContext: { input: 0.2, output: 0.75, cachedInput: 0.02, cacheWrite5m: 0.25 } }],
  [/gpt-5\.6-luna/, { input: 0.2, output: 1.2, cachedInput: 0.02, cacheWrite5m: 0.25, longContextThreshold: 272_000, longContext: { input: 0.4, output: 1.8, cachedInput: 0.04, cacheWrite5m: 0.5 } }],
  [/gpt-5\.6-terra/, { input: 2, output: 12, cachedInput: 0.2, cacheWrite5m: 2.5, longContextThreshold: 272_000, longContext: { input: 4, output: 18, cachedInput: 0.4, cacheWrite5m: 5 } }],
  [/gpt-5\.6(?:-sol)?(?:$|[^a-z])/, { input: 5, output: 30, cachedInput: 0.5, cacheWrite5m: 6.25, longContextThreshold: 272_000, longContext: { input: 10, output: 45, cachedInput: 1, cacheWrite5m: 12.5 } }],
  [/gpt-5\.5/, { input: 5, output: 30, cachedInput: 0.5, longContextThreshold: 272_000, longContext: { input: 10, output: 45, cachedInput: 1 } }],
  [/gpt-5\.4-mini/, { input: 0.75, output: 4.5, cachedInput: 0.075 }],
  [/gpt-5\.4-nano/, { input: 0.2, output: 1.25, cachedInput: 0.02 }],
  [/gpt-5\.4/, { input: 2.5, output: 15, cachedInput: 0.25, longContextThreshold: 272_000, longContext: { input: 5, output: 22.5, cachedInput: 0.5 } }],
  [/gpt-5\.3-codex/, { input: 1.75, output: 14, cachedInput: 0.175 }],
  [/gpt-5\.2/, { input: 1.75, output: 14, cachedInput: 0.175 }],
  [/gpt-5\.1/, { input: 1.25, output: 10, cachedInput: 0.125 }],
  // The small models and embeddings that server products use, OpenAI API standard rates.
  [/gpt-5-mini/, { input: 0.25, output: 2, cachedInput: 0.025 }],
  [/gpt-5-nano/, { input: 0.05, output: 0.4, cachedInput: 0.005 }],
  [/gpt-4o-mini(?:$|-20)/, { input: 0.15, output: 0.6, cachedInput: 0.075 }],
  [/gpt-4\.1-mini/, { input: 0.4, output: 1.6, cachedInput: 0.1 }],
  [/gpt-4o(?!-)|gpt-4o-20/, { input: 2.5, output: 10, cachedInput: 1.25 }],
  [/text-embedding-3-small/, { input: 0.02, output: 0 }],
  [/gpt-5|gpt5|o[34]|codex/, { input: 1.25, output: 10, cachedInput: 0.125 }],
  [/gpt-4|gpt4/, { input: 2.5, output: 10 }],
  // DeepSeek direct API pricing. Routing execution is explicit and opt-in.
  [/deepseek-v4-flash/, { input: 0.14, output: 0.28, cachedInput: 0.0028 }],
  [/deepseek-v4-pro/, { input: 0.435, output: 0.87, cachedInput: 0.003625 }],
  // Any other DeepSeek route name (for example the `or-deepseek` worker alias) is the paid Flash tier.
  [/deepseek/, { input: 0.14, output: 0.28, cachedInput: 0.0028 }],
  // The self-hosted model has no bill, but the owner wants the spend visible: it is priced as the
  // API-equivalent of a comparable hosted Flash model (DeepSeek V4 Flash rates). An estimate, not a charge.
  [/qwen3\.8-flash-next|^(?:claude\/)?(?:qwen\/)?muse-glimmer-1\.5$/, { input: 0.14, output: 0.28, cachedInput: 0.0028 }],
  // Google (Gemini), Google's public Gemini API list prices at the Standard tier, per 1M tokens
  // (ai.google.dev/gemini-api/docs/pricing, read 21 November 2026; the retired endpoints and their
  // replacements from ai.google.dev/gemini-api/docs/deprecations, same date). A Google AI Ultra
  // subscription is not billed per token, so for a `gemini-subscription` turn these are
  // API-equivalent estimates that keep the models comparable, exactly as the other subscriptions here are.
  // Google's context caching has no write premium — it bills storage per hour — so cache creation is free.
  [/gemini-3\.1-pro/, { input: 2, output: 12, cachedInput: 0.2, cacheWrite5m: 0, longContextThreshold: 200_000, longContext: { input: 4, output: 18, cachedInput: 0.4, cacheWrite5m: 0 } }],
  // `gemini-3-pro-preview` shut down on 9 March 2026 and its endpoint routes to 3.1 Pro, so it is that price.
  [/gemini-3-pro/, { input: 2, output: 12, cachedInput: 0.2, cacheWrite5m: 0, longContextThreshold: 200_000, longContext: { input: 4, output: 18, cachedInput: 0.4, cacheWrite5m: 0 } }],
  // Deprecated: from 1 December 2026 its requests are billed at Gemini 3.8 Flash rates. The published
  // 2.5 Pro tier stays until then, and keeps old calls priced as they were billed.
  [/gemini-2\.5-pro/, { input: 1.25, output: 10, cachedInput: 0.125, cacheWrite5m: 0, longContextThreshold: 200_000, longContext: { input: 2.5, output: 15, cachedInput: 0.25, cacheWrite5m: 0 } }],
  // $0.75 / $3.75 / $0.075 hold through 31 December 2026; Google lists $1.50 / $7.50 / $0.15 from 1 January 2027.
  [/gemini-3\.8-flash(?!-lite)/, { input: 0.75, output: 3.75, cachedInput: 0.075, cacheWrite5m: 0 }],
  // Retired 19 May 2026: its endpoint routes to Gemini 3.6 Flash, whose published rate is the same $0.75 / $3.75.
  [/gemini-3\.5-flash(?!-lite)/, { input: 0.75, output: 3.75, cachedInput: 0.075, cacheWrite5m: 0 }],
  [/gemini-3\.5-flash-lite/, { input: 0.3, output: 2.5, cachedInput: 0.03, cacheWrite5m: 0 }],
  [/gemini-3-flash-preview/, { input: 0.5, output: 3, cachedInput: 0.05, cacheWrite5m: 0 }],
  // Any other Gemini model (a Flash-Lite or Live tier, or a name the list above does not carry).
  [/gemini.*pro/, { input: 1.25, output: 10 }],
  [/gemini/, { input: 0.3, output: 2.5 }],
];

const UTC_DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

type PriceTimestamp = number | string | Date;

interface OpenRouterPriceSelection {
  price?: ModelPrice;
  timestamp?: Date;
}

function openRouterPrice(model: string | undefined, timestamp?: PriceTimestamp): OpenRouterPriceSelection {
  if (!model) return { price: { input: 0, output: 0, unknown: true } };
  const cache = loadOpenRouterPriceCache();
  const slug = cache?.models.find((candidate) => candidate.id === model);
  if (!cache || !slug) return { price: { input: 0, output: 0, unknown: true } };
  const date = timestamp === undefined ? undefined : new Date(timestamp);
  if (date && !Number.isFinite(date.getTime())) return { price: { input: 0, output: 0, unknown: true } };
  const selected = openRouterOverride(slug, date);
  if (date && (slug.overrides?.filter((override) => override.minPromptTokens === undefined && utcTime(override, date)).length ?? 0) > 1) {
    return { price: { input: 0, output: 0, unknown: true } };
  }
  if (slug.overrides?.some((override) => override.utcStart !== undefined || override.utcDays?.length)
    && date === undefined) return { price: { input: 0, output: 0, unknown: true } };
  const merged = { ...slug, ...selected };
  return { timestamp: date, price: {
    input: merged.input,
    output: merged.output,
    cachedInput: merged.cachedInput ?? merged.input,
    cacheWrite5m: merged.cacheWrite5m ?? merged.input,
    cacheWrite1h: merged.cacheWrite1h ?? merged.input,
    estimate: true,
    priceUpdatedAt: cache.updatedAt,
  } };
}

function utcTime(value: OpenRouterPriceOverride | OpenRouterModelPrice, timestamp: Date): boolean {
  const override = value as OpenRouterPriceOverride;
  const minutes = timestamp.getUTCHours() * 100 + timestamp.getUTCMinutes();
  const start = override.utcStart;
  const end = override.utcEnd;
  const withinTime = start === undefined || end === undefined
    ? start === undefined && end === undefined
    : start === end
      ? true
      : start < end
        ? minutes >= start && minutes < end
        : minutes >= start || minutes < end;
  return withinTime && (!override.utcDays?.length || override.utcDays.includes(UTC_DAYS[timestamp.getUTCDay()]!));
}

function openRouterOverride(price: OpenRouterModelPrice, timestamp?: Date): OpenRouterPriceOverride | undefined {
  if (!price.overrides?.length || timestamp === undefined) return undefined;
  const matching = price.overrides.filter((override) => {
    if (override.minPromptTokens !== undefined) return false;
    return utcTime(override, timestamp);
  });
  return matching.length === 1 ? matching[0] : undefined;
}

function openRouterUsagePrice(price: OpenRouterModelPrice, usage: Usage, timestamp?: PriceTimestamp): ModelPrice {
  const selected = openRouterPrice(price.id, timestamp);
  const base = selected.price!;
  const matching = price.overrides?.filter((override) => override.minPromptTokens !== undefined
    && usage.input + usage.cacheRead + usage.cache5m + usage.cache1h >= override.minPromptTokens
    && (!(override.utcStart !== undefined || override.utcDays?.length)
      || (selected.timestamp !== undefined && utcTime(override, selected.timestamp))));
  if (!matching?.length) return base;
  if (matching.length > 1) return { input: 0, output: 0, unknown: true };
  const override = matching[0]!;
  return { ...base,
    ...(override.input !== undefined ? { input: override.input } : {}),
    ...(override.output !== undefined ? { output: override.output } : {}),
    ...(override.cachedInput !== undefined ? { cachedInput: override.cachedInput } : {}),
    ...(override.cacheWrite5m !== undefined ? { cacheWrite5m: override.cacheWrite5m } : {}),
    ...(override.cacheWrite1h !== undefined ? { cacheWrite1h: override.cacheWrite1h } : {}),
  };
}

export function priceFor(model: string | undefined, provider?: string, timestamp?: PriceTimestamp): ModelPrice {
  if (!model) return { input: 0, output: 0 };
  if (provider?.toLowerCase() === "openrouter") return openRouterPrice(model, timestamp).price!;
  // A managed gateway alias names its provider first (`gemini/gemini-3.1-pro-preview`); the model behind
  // it is what Google prices, so the alias prefix never hides a price from the table above.
  const m = model.toLowerCase().replace(/^gemini\//, "");
  for (const [re, p] of PRICES) if (re.test(m)) return p;
  return { input: 0, output: 0 }; // <synthetic>, unknown
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cache5m: number;
  cache1h: number;
}

export function usagePriceFor(model: string | undefined, u: Usage, provider?: string, timestamp?: PriceTimestamp): ModelPrice {
  let base = priceFor(model, provider, timestamp);
  if (provider?.toLowerCase() === "openrouter" && model) {
    const slug = loadOpenRouterPriceCache()?.models.find((candidate) => candidate.id === model);
    if (slug) base = openRouterUsagePrice(slug, u, timestamp);
  }
  const contextTokens = u.input + u.cacheRead + u.cache5m + u.cache1h;
  return base.longContext && base.longContextThreshold && contextTokens > base.longContextThreshold
    ? base.longContext
    : base;
}

function costAt(p: ModelPrice, u: Usage): number {
  return (
    (u.input * p.input +
      u.output * p.output +
      u.cacheRead * (p.cachedInput ?? 0.1 * p.input) +
      u.cache5m * (p.cacheWrite5m ?? 1.25 * p.input) +
      u.cache1h * (p.cacheWrite1h ?? 2 * p.input)) /
    1e6
  );
}

export function usageCost(model: string | undefined, u: Usage, provider?: string, timestamp?: PriceTimestamp): number {
  return costAt(usagePriceFor(model, u, provider, timestamp), u);
}

/**
 * The cost of a total that sums many requests, at the model's standard rates. The long-context rates depend on the size
 * of one request, which such a total does not tell. Undefined when the model has no price.
 */
export function summedUsageCost(model: string | undefined, u: Usage, timestamp?: PriceTimestamp): number | undefined {
  const price = priceFor(model, undefined, timestamp);
  return price.unknown || !(price.input || price.output) ? undefined : costAt(price, u);
}

// Rough chars→tokens for tool args/results (not billed directly; they enter
// context and are paid via cache write + reads on subsequent calls).
export function estTokens(chars: number): number {
  return Math.round(chars / 4);
}

// Cost a tool result imposes on the rest of the session: one cache write
// (1.25x) plus a 0.1x cache read on each subsequent API call in the session.
export function contextCost(
  tokens: number,
  model: string | undefined,
  subsequentCalls: number,
): number {
  const p = priceFor(model);
  return ((tokens * p.input) / 1e6) * (1.25 + 0.1 * Math.max(0, subsequentCalls));
}
