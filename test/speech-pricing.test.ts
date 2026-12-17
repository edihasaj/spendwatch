import { describe, expect, test } from "bun:test";
import { speechCostUsd, speechPrice } from "../src/speech-pricing";
import { asSpeechLine, type SpeechLine } from "../src/speech-usage";

const TS = "2026-12-17T21:40:03.512Z";

/** A valid ledger line with `over` merged in, parsed through the real validator so tests price what the collector prices. */
function line(over: Record<string, unknown>): SpeechLine | undefined {
  return asSpeechLine({
    usage_version: "speech-usage.v1",
    id: "5b0c2b7a-1d3e-4a1f-9b2c-6f0e1d2c3b4a",
    ts: TS,
    app: "wieldr",
    provider: "openai",
    model: "gpt-4o-mini-tts",
    operation: "tts",
    ok: true,
    ...over,
  });
}

const cost = (over: Record<string, unknown>): number | undefined => speechCostUsd(line(over)!);
const price = (over: Record<string, unknown>) => speechPrice(line(over)!);

describe("speech pricing", () => {
  test("OpenAI gpt-4o-mini-tts estimates text tokens from characters and audio per minute", () => {
    // No usage is ever reported: 88 chars -> ceil(88/4)=22 tokens at $0.60/1M, plus 5.71s at $0.015/min.
    const p = price({ model: "gpt-4o-mini-tts", characters: 88, audio_seconds: 5.71 })!;
    expect(p.costUsd).toBeCloseTo(0.0014407, 12);
    expect(p.estimate).toBe(true);
    // Without audio_seconds only the text part bills, still an estimate.
    const t = price({ model: "gpt-4o-mini-tts", characters: 88 })!;
    expect(t.costUsd).toBeCloseTo(0.0000132, 12);
    expect(t.estimate).toBe(true);
  });

  test("OpenAI tts-1 and tts-1-hd bill per character", () => {
    expect(cost({ model: "tts-1", characters: 1_000_000 })).toBe(15);
    expect(cost({ model: "tts-1-hd", characters: 1_000_000 })).toBe(30);
    expect(cost({ model: "tts-1", characters: 1_000 })).toBeCloseTo(0.015, 12);
  });

  test("OpenAI gpt-4o-transcribe bills reported tokens, falling back to per-minute audio", () => {
    const tokens = { input_token_details_audio_tokens: 1000, input_token_details_text_tokens: 500, output_tokens: 200 };
    // 1000x$6 + 500x$2.5 + 200x$10 per 1M.
    expect(cost({ model: "gpt-4o-transcribe", operation: "stt", provider_usage: tokens })).toBeCloseTo(0.00925, 12);
    // Reported tokens win over audio_seconds.
    expect(cost({ model: "gpt-4o-transcribe", operation: "stt", audio_seconds: 600, provider_usage: tokens })).toBeCloseTo(0.00925, 12);
    expect(cost({ model: "gpt-4o-transcribe", operation: "stt", audio_seconds: 60 })).toBeCloseTo(0.006, 12);
  });

  test("OpenAI gpt-4o-mini-transcribe bills its lower tiers", () => {
    const tokens = { input_token_details_audio_tokens: 1000, input_token_details_text_tokens: 500, output_tokens: 200 };
    expect(cost({ model: "gpt-4o-mini-transcribe", operation: "stt", provider_usage: tokens })).toBeCloseTo(0.004625, 12);
    expect(cost({ model: "gpt-4o-mini-transcribe", operation: "stt", audio_seconds: 60 })).toBeCloseTo(0.003, 12);
  });

  test("whisper-1 and gpt-transcribe bill per minute", () => {
    expect(cost({ model: "whisper-1", operation: "stt", provider_usage: { seconds: 120 } })).toBeCloseTo(0.012, 12);
    expect(cost({ model: "whisper-1", operation: "stt", audio_seconds: 120 })).toBeCloseTo(0.012, 12);
    expect(cost({ model: "gpt-transcribe", operation: "stt", audio_seconds: 100 })).toBeCloseTo(0.0075, 12);
    expect(cost({ model: "whisper-1", operation: "stt" })).toBeUndefined();
  });

  test("Gemini TTS prefers reported tokens, estimates from characters and audio at 25 tokens/s", () => {
    const over = { provider: "gemini", model: "gemini-3.8-flash-tts", characters: 88, audio_seconds: 5.71 };
    // Wieldr's Interactions API shape: 21 input at $0.50/1M + 143 output at $9.00/1M.
    const reported = price({ ...over, provider_usage: { total_input_tokens: 21, total_output_tokens: 143 } })!;
    expect(reported.costUsd).toBeCloseTo(0.0012975, 12);
    expect(reported.estimate).toBe(false);
    // The older usageMetadata shape prices the same.
    expect(cost({ ...over, provider_usage: { promptTokenCount: 21, candidatesTokenCount: 143 } })).toBeCloseTo(0.0012975, 12);
    // Nothing reported: ceil(88/4)=22 at $0.50/1M + 5.71sx25=142.75 at $9.00/1M, marked an estimate.
    const estimated = price({ ...over })!;
    expect(estimated.costUsd).toBeCloseTo(0.00129575, 12);
    expect(estimated.estimate).toBe(true);
  });

  test("Gemini 3.8 TTS switches to its 2027 rates by the line's own ts", () => {
    const tts = { provider: "gemini", model: "gemini-3.8-flash-tts", characters: 88, provider_usage: { total_input_tokens: 21, total_output_tokens: 143 } };
    const before = cost({ ...tts, ts: "2026-12-31T23:59:59.000Z" });
    expect(before).toBeCloseTo(0.0012975, 12);
    const after = cost({ ...tts, ts: "2027-01-01T00:00:00.000Z" });
    expect(after).toBeCloseTo(0.002595, 12); // 21x$1 + 143x$18 per 1M
    const lite = { provider: "gemini", model: "gemini-3.8-flash-lite-tts", characters: 88, provider_usage: { total_input_tokens: 1000, total_output_tokens: 1000 } };
    const liteBefore = cost(lite);
    expect(liteBefore).toBeCloseTo(0.0065, 12); // 1000x$0.50 + 1000x$6 per 1M
    const liteAfter = cost({ ...lite, ts: "2027-01-01T00:00:00.000Z" });
    expect(liteAfter).toBeCloseTo(0.013, 12); // 1000x$1 + 1000x$12 per 1M
  });

  test("the other Gemini TTS tiers bill their listed rates", () => {
    const usage = { total_input_tokens: 1000, total_output_tokens: 1000 };
    expect(cost({ provider: "gemini", model: "gemini-2.5-flash-preview-tts", operation: "tts", characters: 100, provider_usage: usage })).toBeCloseTo(0.0105, 12);
    expect(cost({ provider: "gemini", model: "gemini-2.5-pro-preview-tts", operation: "tts", characters: 100, provider_usage: usage })).toBeCloseTo(0.021, 12);
    expect(cost({ provider: "gemini", model: "gemini-3.1-flash-tts-preview", operation: "tts", characters: 100, provider_usage: usage })).toBeCloseTo(0.021, 12);
  });

  test("Gemini transcription bills reported tokens, thinking as output, and falls back to the per-minute estimate", () => {
    // 500 x $1.25/1M + 50 x $7.50/1M
    expect(cost({ provider: "gemini", model: "gemini-transcribe-1", operation: "stt", provider_usage: { promptTokenCount: 500, candidatesTokenCount: 50 } })).toBeCloseTo(0.001, 12);
    // Interactions shape; 10 thinking tokens bill as output: 500 x $2/1M + 60 x $12/1M
    expect(cost({ provider: "gemini", model: "gemini-3.5-transcribe", operation: "stt", provider_usage: { total_input_tokens: 500, total_output_tokens: 50, total_thought_tokens: 10 } })).toBeCloseTo(0.00172, 12);
    const fallback = price({ provider: "gemini", model: "gemini-transcribe-1", operation: "stt", audio_seconds: 90 });
    expect(fallback?.costUsd).toBeCloseTo(0.0048, 12);
    expect(fallback?.estimate).toBe(true);
    expect(cost({ provider: "gemini", model: "gemini-transcribe-live-1", operation: "stt", audio_seconds: 60 })).toBeUndefined();
  });

  test("ElevenLabs bills list prices from characters, not the credit figure, and Scribe per audio hour", () => {
    const over = { provider: "elevenlabs", operation: "tts" as const };
    expect(cost({ ...over, model: "eleven_multilingual_v2", characters: 10_000 })).toBeCloseTo(0.8, 12);
    expect(cost({ ...over, model: "eleven_v3", characters: 10_000 })).toBeCloseTo(0.8, 12);
    expect(cost({ ...over, model: "eleven_v4", characters: 10_000 })).toBeCloseTo(0.8, 12);
    // character_cost credits are evidence, never the price.
    expect(cost({ ...over, model: "eleven_multilingual_v2", characters: 10_000, provider_usage: { character_cost: 5 } })).toBeCloseTo(0.8, 12);
    expect(cost({ ...over, model: "eleven_flash_v2_5", characters: 10_000 })).toBeCloseTo(0.4, 12);
    expect(cost({ ...over, model: "eleven_turbo_v2_5", characters: 10_000 })).toBeCloseTo(0.4, 12);
    expect(cost({ provider: "elevenlabs", model: "scribe_v2", operation: "stt", audio_seconds: 3600 })).toBeCloseTo(0.2, 12);
    expect(cost({ provider: "elevenlabs", model: "scribe_v3", operation: "stt", audio_seconds: 1800 })).toBeCloseTo(0.1, 12);
  });

  test("Google Cloud TTS bills its voice families per character", () => {
    const over = { provider: "google-cloud", operation: "tts" as const, characters: 1_000_000 };
    expect(cost({ ...over, voice: "en-US-Chirp3-HD-Charon" })).toBe(30);
    expect(cost({ ...over, voice: "en-US-Neural2-A" })).toBe(16);
    expect(cost({ ...over, voice: "en-US-Studio-Q" })).toBe(160);
    expect(cost({ ...over, voice: "en-US-Wavenet-A" })).toBe(4);
    expect(cost({ ...over, voice: "en-US-Standard-A" })).toBe(4);
    // No voice name means no family to price.
    expect(cost({ provider: "google-cloud", operation: "tts", characters: 1000, model: "tts" })).toBeUndefined();
  });

  test("Google Cloud STT V2 bills billed duration, falling back to audio_seconds", () => {
    const over = { provider: "google-cloud", model: "google-speech-v2", operation: "stt" as const };
    expect(cost({ ...over, provider_usage: { totalBilledDuration_seconds: 120 } })).toBeCloseTo(0.032, 12);
    expect(cost({ ...over, audio_seconds: 60 })).toBeCloseTo(0.016, 12);
    expect(cost(over)).toBeUndefined();
  });

  test("anything else is unpriced, not $0", () => {
    expect(cost({ model: "some-new-tts", characters: 100 })).toBeUndefined();
    expect(cost({ provider: "elevenlabs", model: "eleven_unknown", characters: 100 })).toBeUndefined();
    expect(cost({ model: "gpt-4o-transcribe", operation: "stt" })).toBeUndefined();
  });
});
