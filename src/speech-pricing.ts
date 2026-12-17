// Dated USD list prices for the `speech-usage.v1` ledger (see docs/app-speech.md). Each line is priced from what
// its provider reported, in this order: provider-reported tokens or billed seconds, then characters / audio_seconds.
// A model with no confirmed price is unpriced — `undefined`, displayed as `unavailable`, never $0. Rates carry an
// `effectiveFrom` so a price change is applied by the line's own `ts`, keeping old calls at what they were billed.
//
// Official pages read 2026-12-17: OpenAI TTS/STT (openai.com/api/pricing and platform.openai.com/docs/guides/text-to-speech),
// Gemini TTS (ai.google.dev/gemini-api/docs/pricing, incl. the 1 January 2027 increase), ElevenLabs
// (elevenlabs.io/pricing), Google Cloud TTS/STT (cloud.google.com/text-to-speech/pricing, cloud.google.com/speech-to-v2).
// Free tiers are ignored: everything is billed at list price.
import type { SpeechLine } from "./speech-usage";

/** What a line costs: its USD amount and whether any part of it was estimated rather than billed per unit. */
export interface SpeechPrice {
  costUsd: number;
  /** True when a component was estimated (e.g. chars→tokens), not taken from provider-reported usage. */
  estimate: boolean;
}

const per = (tokens: number, perMillion: number): number => (tokens * perMillion) / 1e6;
const perK = (chars: number, perThousand: number): number => (chars * perThousand) / 1e3;
const perMinute = (seconds: number, perMin: number): number => (seconds * perMin) / 60;
const perHour = (seconds: number, perHr: number): number => (seconds * perHr) / 3600;
const ceilTokens = (chars: number): number => Math.ceil(chars / 4);

/** The last era whose `effectiveFrom` the call's timestamp has reached (eras are listed oldest first). */
interface Era {
  effectiveFrom?: string;
}
function pickEra<T extends Era>(eras: T[], tsMs: number): T {
  let chosen = eras[0]!;
  for (const era of eras) if (era.effectiveFrom !== undefined && tsMs >= Date.parse(era.effectiveFrom)) chosen = era;
  return chosen;
}

/** A finite non-negative number from a `provider_usage` field, or undefined when it reports none. */
function reported(usage: Record<string, number> | undefined, ...keys: string[]): number | undefined {
  if (!usage) return undefined;
  for (const key of keys) {
    const value = usage[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

// Gemini TTS bills output audio at 25 tokens per second (ai.google.dev/gemini-api/docs/speech-generation).
const GEMINI_TTS_TOKENS_PER_SECOND = 25;

interface TtsRate extends Era {
  input: number;
  output: number;
}

function geminiTts(model: string, tsMs: number): TtsRate[] | undefined {
  const m = model.toLowerCase();
  // The 3.8 tiers carry Google's listed increase from 1 January 2027.
  if (/gemini-3\.8-flash(?!-lite)[\w.]*-tts/.test(m)) {
    return [{ input: 0.5, output: 9 }, { effectiveFrom: "2027-01-01T00:00:00Z", input: 1, output: 18 }];
  }
  if (/gemini-3\.8-flash-lite[\w.]*-tts/.test(m)) {
    return [{ input: 0.5, output: 6 }, { effectiveFrom: "2027-01-01T00:00:00Z", input: 1, output: 12 }];
  }
  if (/gemini-2\.5-flash-preview-tts/.test(m)) return [{ input: 0.5, output: 10 }];
  if (/gemini-2\.5-pro-preview-tts/.test(m)) return [{ input: 1, output: 20 }];
  if (/gemini-3\.1-flash-tts-preview/.test(m)) return [{ input: 1, output: 20 }];
  return undefined;
}

// Gemini transcription (ai.google.dev/gemini-api/docs/pricing, read 2026-12-17): audio input per 1M tokens and text
// output (thinking included) per 1M tokens, plus Google's blended per-minute estimate (25 audio tokens per second in,
// 175 text tokens per minute out) for a line with no reported tokens.
const GEMINI_STT: Record<string, { input: number; output: number; perMinute: number }> = {
  "gemini-transcribe-1": { input: 1.25, output: 7.5, perMinute: 0.0032 },
  "gemini-3.5-transcribe": { input: 2, output: 12, perMinute: 0.005 },
};

function geminiTranscription(line: SpeechLine, model: string): SpeechPrice | undefined {
  const rate = GEMINI_STT[model];
  if (!rate) return undefined;
  const usage = line.provider_usage;
  const input = reported(usage, "total_input_tokens", "promptTokenCount");
  const output = reported(usage, "total_output_tokens", "candidatesTokenCount");
  if (input !== undefined || output !== undefined) {
    const thoughts = reported(usage, "total_thought_tokens", "thoughtsTokenCount") ?? 0;
    return { costUsd: per(input ?? 0, rate.input) + per((output ?? 0) + thoughts, rate.output), estimate: false };
  }
  return line.audio_seconds === undefined ? undefined : { costUsd: perMinute(line.audio_seconds, rate.perMinute), estimate: true };
}

/** Google Cloud TTS is billed by voice family; the voice name arrives in `voice`, sometimes in `model`. */
function googleCloudTtsRate(voice: string): number | undefined {
  const v = voice.toLowerCase();
  if (v.includes("chirp3-hd")) return 30;
  if (v.includes("neural2")) return 16;
  if (v.includes("studio")) return 160;
  if (v.includes("wavenet") || v.includes("standard")) return 4;
  return undefined;
}

/**
 * The USD cost of one ledger line, or `undefined` when no confirmed price covers it (unpriced). Provider-reported
 * tokens or billed seconds win; characters and audio_seconds are the fallback. `estimate` says a figure was
 * derived (chars→tokens, per-second audio) instead of read from what the provider billed.
 */
export function speechPrice(line: SpeechLine): SpeechPrice | undefined {
  const usage = line.provider_usage;
  const ts = Date.parse(line.ts);
  const model = line.model.toLowerCase();

  if (line.provider === "openai") {
    if (line.operation === "tts") {
      if (model === "gpt-4o-mini-tts") {
        // This model reports no usage: price text tokens (ceil of chars/4) at $0.60/1M and audio output at
        // OpenAI's launch-time estimate of $0.015 per minute of audio. Without audio_seconds only the text part bills.
        const textTokens = reported(usage, "input_tokens", "input_token_details_text_tokens");
        const audioTokens = reported(usage, "output_tokens");
        let cost = 0;
        let estimate = false;
        if (textTokens !== undefined) cost += per(textTokens, 0.6);
        else if (line.characters !== undefined) { cost += per(ceilTokens(line.characters), 0.6); estimate = true; }
        else return undefined;
        if (audioTokens !== undefined) cost += per(audioTokens, 12);
        else if (line.audio_seconds !== undefined) { cost += perMinute(line.audio_seconds, 0.015); estimate = true; }
        return { costUsd: cost, estimate };
      }
      if (model === "tts-1") return line.characters === undefined ? undefined : { costUsd: per(line.characters, 15), estimate: false };
      if (model === "tts-1-hd") return line.characters === undefined ? undefined : { costUsd: per(line.characters, 30), estimate: false };
      return undefined;
    }
    // Transcription: per-token when the API reported them, else per minute of audio.
    if (model === "gpt-4o-transcribe" || model === "gpt-4o-mini-transcribe") {
      const [audioIn, textIn, out, perMin] = model === "gpt-4o-transcribe"
        ? [6, 2.5, 10, 0.006] as const
        : [3, 1.25, 5, 0.003] as const;
      const audioTokens = reported(usage, "input_token_details_audio_tokens");
      const textTokens = reported(usage, "input_token_details_text_tokens");
      const outputTokens = reported(usage, "output_tokens");
      if (audioTokens !== undefined || textTokens !== undefined || outputTokens !== undefined) {
        return {
          costUsd: per(audioTokens ?? 0, audioIn) + per(textTokens ?? 0, textIn) + per(outputTokens ?? 0, out),
          estimate: false,
        };
      }
      return line.audio_seconds === undefined ? undefined : { costUsd: perMinute(line.audio_seconds, perMin), estimate: false };
    }
    if (model === "whisper-1") {
      const seconds = reported(usage, "seconds") ?? line.audio_seconds;
      return seconds === undefined ? undefined : { costUsd: perMinute(seconds, 0.006), estimate: false };
    }
    if (model === "gpt-transcribe") {
      const seconds = reported(usage, "seconds") ?? line.audio_seconds;
      return seconds === undefined ? undefined : { costUsd: perMinute(seconds, 0.0045), estimate: false };
    }
    return undefined;
  }

  if (line.provider === "gemini") {
    if (line.operation !== "tts") return geminiTranscription(line, model);
    const rates = geminiTts(model, ts);
    if (!rates) return undefined;
    const rate = pickEra(rates, ts);
    const inTokens = reported(usage, "total_input_tokens", "promptTokenCount");
    const outTokens = reported(usage, "total_output_tokens", "candidatesTokenCount");
    let estimate = false;
    let input = inTokens;
    if (input === undefined) {
      if (line.characters === undefined) return undefined;
      input = ceilTokens(line.characters);
      estimate = true;
    }
    let output = outTokens;
    if (output === undefined) {
      if (line.audio_seconds === undefined) return undefined;
      output = line.audio_seconds * GEMINI_TTS_TOKENS_PER_SECOND;
      estimate = true;
    }
    return { costUsd: per(input, rate.input) + per(output, rate.output), estimate };
  }

  if (line.provider === "elevenlabs") {
    // Priced from `characters` at list price, never from the `character_cost` credit figure.
    if (/scribe_v[23]/.test(model)) {
      const seconds = line.audio_seconds;
      return seconds === undefined ? undefined : { costUsd: perHour(seconds, 0.2), estimate: false };
    }
    if (line.characters === undefined) return undefined;
    if (/eleven_flash_v2_5|eleven_turbo_v2_5/.test(model)) return { costUsd: perK(line.characters, 0.04), estimate: false };
    if (/eleven_multilingual_v2|eleven_v[34]/.test(model)) return { costUsd: perK(line.characters, 0.08), estimate: false };
    return undefined;
  }

  if (line.provider === "google-cloud") {
    if (line.operation === "stt") {
      const seconds = reported(usage, "totalBilledDuration_seconds") ?? line.audio_seconds;
      return seconds === undefined ? undefined : { costUsd: perMinute(seconds, 0.016), estimate: false };
    }
    const rate = googleCloudTtsRate(line.voice ?? line.model);
    if (rate === undefined || line.characters === undefined) return undefined;
    return { costUsd: per(line.characters, rate), estimate: false };
  }

  return undefined;
}

/** The USD cost of a line, or `undefined` when it is unpriced. */
export function speechCostUsd(line: SpeechLine): number | undefined {
  return speechPrice(line)?.costUsd;
}
