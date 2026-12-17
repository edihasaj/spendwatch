---
summary: "Threadvoice and the Wieldr server append speech-usage.v1 ledgers; Spendwatch prices each line from a dated list-price table and shows them as the threadvoice and wieldr sources."
read_when:
  - Changing the speech-usage.v1 ledger format or the apps that write it.
  - Adding or changing speech model pricing (src/speech-pricing.ts).
  - Changing the threadvoice or wieldr source, its default directories or its config roots.
---

# App speech spend

Threadvoice (a Mac app) and the Wieldr server make real paid calls to speech
providers and leave no transcripts. Each appends a `speech-usage.v1` ledger
about its own calls, and Spendwatch reads it as two sources,
`threadvoice` and `wieldr`, attributed to the machine label as usual
(`studio:wieldr`).

## The ledger format (speech-usage.v1)

One JSON object per line (JSONL), one line per real HTTP call to a speech
provider. Files are monthly: `speech-usage-YYYY-MM.jsonl` (UTC month of `ts`).
Append only. Directory mode 0700, file mode 0600. A logging failure must never
fail, delay or change the speech call; log the failure to the app's normal log
(without text) and move on.

Never write: the spoken or transcribed text, audio, API keys, tokens, thread or
conversation ids, file paths, user names, or provider error bodies.

Fields:

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `usage_version` | `"speech-usage.v1"` | yes | Schema marker |
| `id` | string (UUID v4) | yes | Unique per call; Spendwatch dedupes on it |
| `ts` | string, ISO 8601 UTC with ms | yes | When the provider call finished |
| `app` | `"threadvoice"` or `"wieldr"` | yes | Which app made the call |
| `client` | string | no | `"mac"`, `"ios"`, `"android"`, `"server"` |
| `provider` | `"openai"`, `"gemini"`, `"elevenlabs"`, `"google-cloud"` | yes | Provider billed |
| `model` | string | yes | Exact model id sent to the provider |
| `operation` | `"tts"` or `"stt"` | yes | Read aloud or transcription |
| `voice` | string | no | TTS voice id |
| `characters` | integer | tts: yes | Unicode scalar count of the text sent for synthesis (0 for stt) |
| `audio_seconds` | number | when known | TTS: duration of audio returned. STT: duration of audio sent. Omit when unknown; never guess |
| `audio_bytes` | integer | no | Bytes of audio returned (tts) or sent (stt) |
| `provider_usage` | object of finite non-negative numbers | when the provider reports it | Copy numeric usage the provider returned, using the provider's own field names flattened with `_` (e.g. OpenAI `usage.input_tokens` -> `input_tokens`, `usage.input_token_details.audio_tokens` -> `input_token_details_audio_tokens`; Gemini `usageMetadata.promptTokenCount` -> `promptTokenCount`, and `candidatesTokensDetails[].tokenCount` per modality -> `candidatesTokensDetails_AUDIO`; ElevenLabs `character-cost` header -> `character_cost`). Numbers only. |
| `ok` | boolean | yes | true when the provider returned success |
| `status` | integer | no | HTTP status from the provider (0 for a network failure) |
| `duration_ms` | integer | no | Wall time of the provider call |

Example:

```json
{"usage_version":"speech-usage.v1","id":"5b0c...","ts":"2026-12-17T21:40:03.512Z","app":"wieldr","client":"server","provider":"gemini","model":"gemini-3.8-flash-tts","operation":"tts","voice":"Kore","characters":88,"audio_seconds":5.71,"audio_bytes":274160,"provider_usage":{"promptTokenCount":21,"candidatesTokenCount":143},"ok":true,"status":200,"duration_ms":3812}
```

Rules:
- Log only real provider calls. A call served from a cache, the on-device Apple
  voice, or a request forwarded to another app that logs it itself (Threadvoice's
  "Wieldr" voice goes to the Wieldr server, which logs it) is not logged, so
  nothing counts twice.
- A failed call is logged with `ok:false` (providers usually do not bill it, but
  it is evidence). A retry is a separate line.
- A long text split into several provider requests gives one line per request.

## Enabling a source

No config file is needed. Without one, each source reads its app's own ledger
directory when that directory exists, and stays out of the report otherwise:

| Source | Default directory |
| --- | --- |
| `wieldr` | `MISSION_RUNTIME_SPEECH_USAGE_DIR` (`off` disables it), else `speech-usage/` beside `MISSION_RUNTIME_DB_PATH`, else `~/.local/state/mission-runtime/speech-usage` |
| `threadvoice` | `THREADVOICE_SPEECH_USAGE_DIR`, else `~/Library/Application Support/Threadvoice/usage` |

The monthly files (`speech-usage-YYYY-MM.jsonl`) in the directory are all read,
whole, on every discovery. An id seen twice is one call.

A config file with `roots` replaces the default discovery of **every** source,
not only these two, so add one only if you list all the roots you want. In it,
the root's `path` is the ledger directory:

```json
{ "roots": [
  { "agent": "wieldr", "account": "server", "path": "~/.local/state/mission-runtime/speech-usage" },
  { "agent": "threadvoice", "path": "~/Library/Application Support/Threadvoice/usage" }
] }
```

Without `account` the account is `default`. Asked for by name (`--agent wieldr`)
with a missing directory, the source says `ledger directory not found`; with a
config file that has no root for it, `needs a <name> root in the config`.

## Pricing

`src/speech-pricing.ts` prices each line in USD. Preference per line:
provider-reported tokens or billed seconds first, then `characters` /
`audio_seconds`. A model with no confirmed price is **unpriced**: its cost
renders `unavailable` (never a free $0) and its name gains `(unpriced)`.
An estimated line gains `(estimate)` in the model name. Each dated entry
carries an `effectiveFrom`, so a price change applies by the line's own `ts`
and old calls keep what they were billed.

Official pages read 2026-12-17: OpenAI (`openai.com/api/pricing`,
`platform.openai.com/docs/guides/text-to-speech`), Gemini
(`ai.google.dev/gemini-api/docs/pricing`), ElevenLabs
(`elevenlabs.io/pricing`), Google Cloud
(`cloud.google.com/text-to-speech/pricing`, `cloud.google.com/speech-to-v2`).

| provider | model / family | price |
|---|---|---|
| openai | `gpt-4o-mini-tts` | $0.60/1M text input tokens + $12.00/1M audio output tokens; reports no usage, so text = ceil(characters/4) and audio = audio_seconds x $0.015/min (OpenAI's launch-time per-minute estimate; **estimate**). No `audio_seconds`: text part only, still an estimate |
| openai | `tts-1` / `tts-1-hd` | $15.00 / $30.00 per 1M characters |
| openai | `gpt-4o-transcribe` | $6.00/1M audio input tokens, $2.50/1M text input tokens, $10.00/1M output tokens (`input_token_details_audio_tokens`, `input_token_details_text_tokens`, `output_tokens`); fallback $0.006/min of `audio_seconds` |
| openai | `gpt-4o-mini-transcribe` | $3.00 / $1.25 / $5.00 per 1M (same fields); fallback $0.003/min |
| openai | `whisper-1` | $0.006/min using `seconds` or `audio_seconds` |
| openai | `gpt-transcribe` | $0.0045/min |
| gemini | `gemini-3.8-flash-tts` | input $0.50/1M, output $9.00/1M until 2026-12-31 23:59:59Z; $1.00 / $18.00 from 2027-01-01 |
| gemini | `gemini-3.8-flash-lite-tts` | $0.50 / $6.00 per 1M until 2026-12-31 23:59:59Z; $1.00 / $12.00 from 2027-01-01 |
| gemini | `gemini-2.5-flash-preview-tts` | $0.50 / $10.00 per 1M |
| gemini | `gemini-2.5-pro-preview-tts` | $1.00 / $20.00 per 1M |
| gemini | `gemini-3.1-flash-tts-preview` | $1.00 / $20.00 per 1M |
| gemini | TTS tokens | reported `total_input_tokens`/`total_output_tokens` (or `promptTokenCount`/`candidatesTokenCount`) when present; else input = ceil(characters/4) and output = audio_seconds x 25 (25 audio tokens per second) — an estimate |
| gemini | `gemini-transcribe-1` (stt) | $1.25/1M audio input tokens, $7.50/1M output tokens (thinking included); without reported tokens, Google's blended estimate of $0.0032 per minute of `audio_seconds` (marked estimate) |
| gemini | `gemini-3.5-transcribe` (stt, deprecated) | $2.00/1M input, $12.00/1M output; fallback $0.005 per minute (estimate) |
| gemini | other transcription models (e.g. `gemini-transcribe-live-1`) | **unpriced**, never guessed |
| elevenlabs | `eleven_multilingual_v2`, `eleven_v3`, `eleven_v4` | $0.08 per 1,000 characters |
| elevenlabs | `eleven_flash_v2_5`, `eleven_turbo_v2_5` | $0.04 per 1,000 characters |
| elevenlabs | Scribe (`scribe_v2`, `scribe_v3`) | $0.20 per audio hour of `audio_seconds` |
| elevenlabs | pricing basis | `characters` at list price, never the `character_cost` credit figure |
| google-cloud | TTS voice family (matched in `voice`, else `model`) | `Chirp3-HD` $30/1M characters, `Neural2` $16/1M, `Studio` $160/1M, `Wavenet`/`Standard` $4/1M |
| google-cloud | STT V2 | $0.016/min using `totalBilledDuration_seconds`, else `audio_seconds` |
| anything else | | unpriced |

## What is not counted

- **Failed calls.** `ok:false` lines give neither cost nor a request; providers
  usually do not bill them, and the apps keep them in the ledger as evidence.
  Spendwatch skips them silently.
- **Free tiers.** Google Cloud TTS/STT and any provider free allowance is
  billed here at full list price: spend stays visible and comparable.
- **Phones using their own keys.** A call served from a cache, the on-device
  Apple voice, or another app that logs itself (Threadvoice's "Wieldr" voice is
  logged by the Wieldr server) is not in the app's own ledger, so it is not
  counted twice — and a device billing its own key never appears in this Mac's
  ledger at all.
- **Malformed lines** are skipped, never thrown: a ledger written by another
  app cannot break a report.
