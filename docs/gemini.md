---
summary: "Gemini spend comes from three records: the CLI's own sessions, Antigravity CLI (`agy`) conversation stores, and the gateway ledger; direct-CLI prices are API-equivalent estimates."
read_when:
  - Changing Gemini parsing, account naming, or the `geminiHome` config key.
  - Changing Antigravity (`agy`) conversation parsing or the field mapping in it.
  - Changing how an Antigravity call is credited to an account (`src/antigravity-account-timeline.ts`).
  - Adding or changing Gemini model pricing.
  - Changing how gateway Gemini rows are billed or deduped.
---

# Gemini reporting

A Gemini turn reaches Spendwatch from one of three sources:

* A **direct `gemini` run** the user started leaves its own session records
  under `~/.gemini` (or a configured root). `src/gemini.ts` parses these.
* A **direct `agy` run or T3 Antigravity turn** leaves a local conversation
  SQLite store. The signed Spendwatch report job on each Mac reads those stores
  alongside the other agent history.
* A turn a **`gemini-subscription` provider** of the gateway served is recorded
  in a disposable home the gateway deletes when the session ends. Nothing
  survives there to parse: the gateway's month ledger
  (`usage/usage-YYYY-MM.jsonl`) is the only record of these turns, and it is
  what bills them. The Codex rollout that proxied the same turn carries the
  marked `resp_gl_*` response id, so `covers`/`claim` drop its copy of the
  call — the turn is billed once, from the ledger.

A row is a Gemini row when its `providerType` is `gemini-subscription`, or —
for a telemetry row imported with the ledger's first creation — when its
provider name maps to Gemini through `SPENDWATCH_GATEWAY_PROVIDER_MAP`. A name
mapped to nothing removes even the built-in `gemini` name, and the row goes
unbilled rather than guessed at.

## Account

Gemini has no `authDirectory`: the sign-in lives in the home the CLI runs in.
A provider may set `geminiHome` in the gateway config; providers that name no
home share the gateway's own, beside its state directory. The account is the
`active` field of that home's `.gemini/google_accounts.json`; a home that
names no active account is the fixed `Unknown Google account`, never a guess
at whoever signed in last.

Two T3 Antigravity profiles, Primary and Secondary, can share one macOS
keychain item, so a profile can be signed in as the other's account. Spendwatch
pins each profile to its account and holds a swapped profile back instead of
merging it. See `docs/quota-accuracy.md` ("Shared keychain and account pins")
and the `spendwatch antigravity-login` command that signs a profile in again.

## Session records

The CLI's `ChatRecordingService` (checked against 0.70.0) writes one JSON
object per line to `<home>/.gemini/tmp/<short id>/chats/session-*.jsonl`, and
`<home>/.gemini/projects.json` maps each project path to that short id. A
metadata record carries `sessionId` and `projectHash`; message records carry
`{ id, timestamp, type: "user" | "gemini", content, model?, tokens?,
toolCalls? }`. The CLI re-appends a whole message as its usage and tool
results arrive and keeps only the last record of an id, so the parser keeps
the last record too — one message is one `api` event.

**Usage.** `tokens.input` is gross of `cached`, so the cache is subtracted
rather than added. `output` and `thoughts` are recorded apart
(`candidatesTokenCount` and `thoughtsTokenCount`) and Google bills thinking at
the output rate, so the two together are a call's billable output. A tool
result that came back `error` (the CLI's own status word; `failed` is never
written) is counted as a failure.

**Older layouts.** An older directory is named by `sha256(projectRoot)`: the
registry's current short id does not match it, so the project comes from the
hash the session's own metadata record carries. Before the CLI moved to JSONL
a session was one `session-*.json` document whose `messages` array holds the
same records, which no line-at-a-time parser can read, so `parseGeminiDoc`
takes the whole document (falling back to lines, as the CLI's own loader does).
A resumed session exists under both names at once and the `.jsonl` holds the
whole record, so the `.json` is read only when its `.jsonl` twin is absent: one
session is one bill, whichever file holds it.

**Subagents.** A subagent keeps its own transcript one level deeper, at
`chats/<parent session id>/<agent id>.jsonl`. It runs its own model calls and
records its own tokens, and the parent's tool record for the child carries no
usage of them, so Spendwatch collects each child transcript once, from that
directory only, and tags its calls as a subagent — the delegated-work
projection in `subagents.ts` shows them by role and by agent without adding a
call to any total.

## Antigravity CLI sessions

Google moved Gemini subscriptions to the Antigravity CLI (`agy`), and T3's
Antigravity providers run it under per-instance app-data homes. Neither leaves
records in the layout `src/gemini.ts` reads, so `src/antigravity-usage.ts`
collects them separately, as the `antigravity` source — never folded into the
`gemini` source. The two archive as separate labels (`gemini` for the CLI and
gateway rows, `antigravity` for `agy` stores), so a month holding both never
reports as `all` and is never stored twice. Asking for `gemini` alone still
includes the default Antigravity homes; a config names an `antigravity` root
instead, and a config naming only Gemini roots disables the Antigravity
defaults as before.

**Where the stores live.** One SQLite file (WAL mode) per conversation, in a
`conversations/` directory:

* T3 instances: `~/.t3/userdata/providers/antigravity/<hash>/antigravity-acp/conversations/<uuid>.db`,
  every `<hash>` directory that exists, not only the profiles Spendwatch knows.
* Direct `agy` runs: `~/.gemini/antigravity-cli/conversations/<uuid>.db`.

The session id is the file name without `.db`: `agy` calls it the cascade id
and repeats it inside every blob.

**Which account a call ran as.** A store names no account, and the sibling
`antigravity-oauth-token` (the `antigravity-acp` directory's, or
`~/.gemini/antigravity-cli`'s) holds only the account the profile is signed in
as *today*. Reading that file at report time credited every call to today's
account, so a profile swapped between accounts moved its history. Each call is
now credited to the account its own `agy` process was signed in as at the call's
time, from the process's log (`src/antigravity-account-timeline.ts`). The sign-in
file is only the fallback. A direct run has no sign-in file when it signs in
through the keychain, so its calls take their account from its log alone.

```
profile logs (one per process; sign-in → last line)
  09:00 sign-in A ───────── 10:00 last line     call 09:30 → A
  11:00 sign-in B ───────── 12:00 last line     call 11:30 → B
  13:00 sign-in A ───────── 14:00 last line     call 13:30 → A
sign-in file today: A      before: every call → A (B's history moved to A)
                           after:  each call → the window that holds it
```

| Step | Rule |
| --- | --- |
| Logs | `<stores>/log/acp-server-<stamp>-<pid>.log` (T3) and `<stores>/log/cli-<stamp>.log` (direct). The stamp is the process start on the local clock. The newest 400 are read; a log over 8 MiB, a link, or a name whose date does not exist is skipped |
| Sign-in | A line `OAuth: authenticated successfully as <address>`. Its glog time (`I1208 21:31:44.749853`, year from the file name) opens a window |
| Window | From a sign-in to the next sign-in in the same log, or to the log's last timed line (end-exclusive, plus 1 ms). A line whose time is not a time is ignored, so it neither signs in nor extends a window |
| One window covers the call | That window's account |
| Parallel windows disagree | The window whose log names the conversation id (`<uuid>` in a glog line, case-insensitive); if that is still ambiguous, the latest sign-in before the call |
| No window covers the call | The sign-in file's account, or `Unknown Google account`, as before |

Only sign-in addresses, glog timestamps and conversation ids leave the parser;
log content is never printed. Logs are read without following links, and each
run builds the timeline once per store directory. Logs named `acp-login-*` are not
read: they record the sign-in flow, and the `acp-server` processes that run the
calls log their own sign-ins.

**History.** Gemini reports are archived per month (`spend_report`). An archive
write replaces a stored month only when the new read observes at least as many
calls (`fullerRead`), so a short read such as `--days 3` never overwrites a
month. A past month is re-attributed by a full re-read of that month, run on the
Mac that holds its stores and logs, while those logs still exist. A month whose
logs are gone re-reads with the sign-in file's account, as before this change.

**The blobs.** `gen_metadata.data`, `steps.metadata` and
`trajectory_metadata_blob.data` are protobuf messages with no published
schema; the reader walks the wire format by field number (field paths below
are `.parent.child` inside length-delimited fields) and bills only:

| Path | Meaning |
| --- | --- |
| `gen_metadata.data.4` | turn id: the user turn the call belongs to. One turn makes many calls (47 rows shared 5 turn ids in a real store), so it is never a dedupe key |
| `.1.4.7` | response id, unique per call — the event's request id and dedupe key (fallback: turn id plus row index) |
| `.1.20` | repeated `{1: key, 2: value}` labels; only `last_step_index` is read, to time the call |
| `.1.4.2` | fresh (uncached) input tokens → `Usage.input` |
| `.1.4.5` | cached input tokens (cache read; grows over the conversation) → `Usage.cacheRead` |
| `.1.4.3` | total output tokens — always `.1.4.9 + .1.4.10` (response + thinking), so the split is never added again |
| `.1.19`, fallback `.3.28` | model id (`gemini-4-neon`, `claude-*`, `gpt-*` pass through; else `gemini-antigravity`) |
| `steps.metadata.1` | the step's `{1: seconds, 2: nanos}` timestamp. A call's time is that of the step at its `last_step_index`; without one, the earliest step whose `steps.metadata.12` (turn id) matches |
| `trajectory_metadata_blob.data.2` | conversation created time, the fallback for a generation with no step |
| `trajectory_metadata_blob.data.7` (or `.1.1`) | workspace URI (`file://…`) → project via `projectFromCwd` |

The blobs also hold prompts, tool arguments and MCP auth headers: nothing
outside those fields is decoded to a string, and no blob content is ever
logged. A row whose bytes do not parse is skipped; a corrupt store never throws
out of the collector.

**Reading a live store.** The CLI keeps these stores open, so Spendwatch opens
read-only and skips a file whose own and `-wal` modification times are older
than the window. A WAL store whose log still needs replay cannot be opened
read-only (no shared-memory file may be created), so that store is copied —
with its log — into a `0700` `mkdtemp` directory under `/tmp`, the copy replays
the log, and the copy is deleted whatever the read does. The original is never
written. Only derived usage, account labels and session identifiers are exported
to the central dashboard.

**No ledger dedupe.** GateFox gateway turns run in disposable homes that are
deleted with the session, so nothing parsed here can duplicate a gateway
ledger row: each store is the whole record of its own conversation.

## Pricing

A Google AI subscription is not billed per token, so Gemini figures are
estimates: each model is priced at Google's current public list rate (the
citations sit beside the entries in `src/pricing.ts`). The gateway's model
alias may carry a `gemini/` provider prefix; `priceFor` strips it before the
lookup. Retired models (`gemini-3-pro-preview`, `gemini-3.5-flash`) keep
entries that route to the model Google directs them to, at its published
rates. Google's context caching bills stored bytes per hour rather than a write
premium, so every listed Gemini entry prices cache creation at zero.
