---
summary: "Agents and scripts without session files are counted from agent-usage.v1 ledgers, one JSONL file per source."
read_when:
  - Adding an agent, script or provider that leaves no session file Spendwatch can read.
  - Changing the agent-usage.v1 format, its pricing, or the ledger sources and their default places.
  - Investigating usage that a provider billed but Spendwatch does not show.
---

# Usage ledgers

Most agents write a session file, and Spendwatch reads that. The rest are counted
from a ledger: a JSONL file with one `agent-usage.v1` record per line. A default
report reads every ledger that exists; `--agent <source>` asks for one by name.

| Source | Shown as | Default file | Written by |
| --- | --- | --- | --- |
| `mission` | Mission Runtime | `mission.jsonl` | collector, from Mission Runtime's PostgreSQL store |
| `probeport` | Probeport | `probeport.jsonl` | collector, from its run folders (Codex turns without a session) |
| `azure` | Azure OpenAI | `azure.jsonl` | collector, from Azure's own token meters |
| `oktapod` | Oktapod | `oktapod.jsonl` | collector, from its usage table |
| `openrouter` | OpenRouter (caller not recorded) | `openrouter.jsonl` | by hand: what OpenRouter billed and no agent recorded |
| `products` | Server products | `products.jsonl` | collector, from what OpenAI, OpenRouter, DeepInfra and Google counted for each product |
| `scripts` | Direct API scripts | `scripts.jsonl` | collector, or any script that calls a model API itself |
| `autoreview` | AutoReview | `~/.autoreview/usage/cloudflare-jobs.jsonl` | AutoReview's controller |

The files are in `~/.local/state/spendwatch/usage`, or `$SPENDWATCH_USAGE_LEDGERS`.
The collector is not part of this repository; it runs before each upload.

## Record

```json
{"usage_version":"agent-usage.v1","attempt_id":"my-script:2026-12-20T10:00:00Z","started_at":"2026-12-20T10:00:00.000Z",
 "updated_at":"2026-12-20T10:05:00.000Z","project":"owner/repo","entries":[{"driver_id":"my-script","provider_id":"openai:api",
 "model":"gpt-6-luna","input_tokens":1200,"cached_input_tokens":1000,"cache_write_input_tokens":0,"output_tokens":80,
 "turns":1,"cost_usd_micros":null}]}
```

- `attempt_id` is the key. A later line with the same id replaces the earlier one.
- `input_tokens` is gross: it includes the cached and the cache-write tokens.
- A record is dated at `started_at`, or at `updated_at` without one. The report
  window selects records by `updated_at`.
- Each entry is one call in a report, however many requests it sums.
- The account is the entry's `provider_id`. Calls to the self-hosted model go to
  its own account, whichever agent made them.

## Cost

A record sums many requests, so its size says nothing about one request. It is
priced at the model's standard rates and never at the long-context rates. Before
this rule, Mission Runtime months were priced at the long-context rates; stored
months keep the cost they were stored with.

A reported `cost_usd_micros` wins, with one exception: the Claude CLI prices a
model it does not know as if it were Claude, so its figure is used only for Claude
models.

## No double counting

Use a ledger only for calls that leave no session file. Mission Runtime and
Probeport run Codex with `--ephemeral`, and Mission Runtime runs Claude with
`--no-session-persistence`. Probeport's Claude turns do leave a session file, so
they are not in its ledger. A script that uses Azure is already in the `azure`
source and must not add those calls to `scripts`.

`products` holds what a provider counted for a product that runs on its own server.
It must leave out each provider project or key whose calls an agent records itself,
such as the project Mission Runtime, Oktapod and quorum share.
