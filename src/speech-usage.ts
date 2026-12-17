// Validates one `speech-usage.v1` ledger line (the format Threadvoice and the Wieldr server append, shared with
// Spendwatch) and turns it into report events. A malformed line is skipped, never thrown: a ledger written by
// another app must not be able to break a report. Failed calls (`ok:false`) are not billed and not counted as
// requests; providers usually do not bill them, and the ledger keeps them as evidence elsewhere.
import type { Event } from "./parse";
import { speechPrice, type SpeechPrice } from "./speech-pricing";

export interface SpeechLine {
  id: string;
  /** ISO 8601 UTC with ms: when the provider call finished. */
  ts: string;
  app: "threadvoice" | "wieldr";
  client?: string;
  provider: "openai" | "gemini" | "elevenlabs" | "google-cloud";
  model: string;
  operation: "tts" | "stt";
  voice?: string;
  characters?: number;
  audio_seconds?: number;
  audio_bytes?: number;
  provider_usage?: Record<string, number>;
  ok: boolean;
  status?: number;
  duration_ms?: number;
}

const APPS = new Set(["threadvoice", "wieldr"]);
const PROVIDERS = new Set(["openai", "gemini", "elevenlabs", "google-cloud"]);
const OPERATIONS = new Set(["tts", "stt"]);

const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isAmount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * The validated line in `value` (a parsed object), or undefined when it is not a well-formed `speech-usage.v1`
 * line. Required fields per the spec: id, ts, app, provider, model, operation, ok — and `characters` for tts.
 * Nothing here throws.
 */
export function asSpeechLine(value: unknown): SpeechLine | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const line = value as Record<string, unknown>;
    if (line.usage_version !== "speech-usage.v1") return undefined;
    if (!isText(line.id) || !isText(line.ts) || !Number.isFinite(Date.parse(line.ts))) return undefined;
    if (!isText(line.app) || !APPS.has(line.app)) return undefined;
    if (!isText(line.provider) || !PROVIDERS.has(line.provider)) return undefined;
    if (!isText(line.model) || !isText(line.operation) || !OPERATIONS.has(line.operation)) return undefined;
    if (typeof line.ok !== "boolean") return undefined;
    if (line.client !== undefined && !isText(line.client)) return undefined;
    if (line.voice !== undefined && !isText(line.voice)) return undefined;
    if (line.operation === "tts" && !isCount(line.characters)) return undefined;
    if (line.characters !== undefined && !isCount(line.characters)) return undefined;
    if (line.audio_seconds !== undefined && !isAmount(line.audio_seconds)) return undefined;
    if (line.audio_bytes !== undefined && !isCount(line.audio_bytes)) return undefined;
    if (line.status !== undefined && !isCount(line.status)) return undefined;
    if (line.duration_ms !== undefined && !isCount(line.duration_ms)) return undefined;
    let usage: Record<string, number> | undefined;
    if (line.provider_usage !== undefined) {
      if (!line.provider_usage || typeof line.provider_usage !== "object" || Array.isArray(line.provider_usage)) return undefined;
      usage = {};
      for (const [key, v] of Object.entries(line.provider_usage as Record<string, unknown>)) {
        if (!isAmount(v)) return undefined;
        usage[key] = v;
      }
    }
    return {
      id: line.id, ts: line.ts, app: line.app as SpeechLine["app"],
      ...(line.client !== undefined ? { client: line.client as string } : {}),
      provider: line.provider as SpeechLine["provider"], model: line.model,
      operation: line.operation as SpeechLine["operation"],
      ...(line.voice !== undefined ? { voice: line.voice as string } : {}),
      ...(line.characters !== undefined ? { characters: line.characters as number } : {}),
      ...(line.audio_seconds !== undefined ? { audio_seconds: line.audio_seconds as number } : {}),
      ...(line.audio_bytes !== undefined ? { audio_bytes: line.audio_bytes as number } : {}),
      ...(usage !== undefined ? { provider_usage: usage } : {}),
      ok: line.ok,
      ...(line.status !== undefined ? { status: line.status as number } : {}),
      ...(line.duration_ms !== undefined ? { duration_ms: line.duration_ms as number } : {}),
    };
  } catch { return undefined; }
}

/** The token counts a call reported, so its model row shows real usage: provider tokens when present, else zeros. */
function reportedTokens(line: SpeechLine): { input: number; output: number } {
  const usage = line.provider_usage;
  if (!usage) return { input: 0, output: 0 };
  const num = (key: string): number => (typeof usage[key] === "number" && Number.isFinite(usage[key]) && usage[key] >= 0 ? usage[key] : 0);
  if (line.provider === "gemini") return { input: num("total_input_tokens") || num("promptTokenCount"), output: num("total_output_tokens") || num("candidatesTokenCount") };
  return { input: num("input_tokens"), output: num("output_tokens") };
}

/**
 * The events one successful line folds: a `meta` (its session is `<app>:<UTC day>`, its project the app name)
 * and an `api` call keyed by the line's own `id`, so re-reading the same ledger never bills a call twice. An
 * unpriced model keeps `costUsd` undefined and says `(unpriced)` in its name; an estimated one says `(estimate)`.
 */
export function speechEvents(line: SpeechLine): Event[] {
  const ts = Date.parse(line.ts);
  const sessionId = `${line.app}:${line.ts.slice(0, 10)}`;
  const price: SpeechPrice | undefined = speechPrice(line);
  const model = price ? (price.estimate ? `${line.model} (estimate)` : line.model) : `${line.model} (unpriced)`;
  const tokens = reportedTokens(line);
  return [
    { t: "meta", sessionId, project: line.app, ts: 0 },
    {
      t: "api", sessionId, requestId: line.id, model,
      usage: { input: tokens.input, output: tokens.output, cacheRead: 0, cache5m: 0, cache1h: 0 },
      ...(price ? { costUsd: price.costUsd } : { unpriced: true }),
      sidechain: false, ts,
    },
  ];
}
