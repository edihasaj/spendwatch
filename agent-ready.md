# Set up spendwatch — instructions for your AI agent

You are setting up [spendwatch](https://github.com/edihasaj/spendwatch) for the user. Do the steps below, then verify. Do not explain the tool back to the user unless they ask — install it, verify it, and report the result.

spendwatch shows token/$ leaderboards across coding agents: which tool calls, shell commands, and prompts spend the most, so the user knows what to automate or fix. It parses each agent's local session transcripts/logs. It is a CLI, not an MCP server.

## Decide which path

| Situation | Path |
|---|---|
| Has Bun, wants to run from source | Clone and run with `bun` (no install step) |
| Wants a standalone binary on PATH | `bun run build` → `bin/spendwatch` |
| Apple Silicon, wants a prebuilt binary | Download the `spendwatch-darwin-arm64` release asset |
| Wants only the private dashboard container | Docker Compose local (synthetic data only) |

## Prerequisites

- [Bun](https://bun.sh) (≥1.0.0) for the source and build paths. Zero runtime dependencies otherwise.
- No API keys or accounts are needed for reports: they read local transcript files already on the machine and make no network calls. `capacity-current` is the one exception — it asks the user's own provider account for its current quota using credentials those tools already store locally. Never ask the user to paste API keys, OAuth tokens, or other secrets into chat, and never write credentials into spendwatch files.
- The user only gets data for agents whose local logs exist on that machine (see "What it reads").

## Install

From source (Bun):

```sh
git clone https://github.com/edihasaj/spendwatch && cd spendwatch
bun run report                 # run directly, no install
bun run build                  # → bin/spendwatch (self-contained, embeds Bun + SQLite)
install -m 0755 bin/spendwatch /opt/homebrew/bin/   # optional: put on PATH
```

Apple Silicon release binary:

```sh
curl -L https://github.com/edihasaj/spendwatch/releases/latest/download/spendwatch-darwin-arm64 -o spendwatch
chmod +x spendwatch
install -m 0755 spendwatch /opt/homebrew/bin/spendwatch
```

Docker local (private dashboard, synthetic data only — host collectors and transcripts are not mounted):

```sh
docker compose -f compose.local.yml up --build -d --wait
# open http://localhost:28899
```

## What it reads

spendwatch reads local logs that the tools themselves write — this is the tool's core purpose, and it is the only reason specific agent names appear here:

- Claude Code: `~/.claude/projects/**/*.jsonl`
- Codex CLI: `~/.codex/sessions/**/rollout-*.jsonl`
- Grok CLI: `~/.grok/sessions/**/updates.jsonl`
- Copilot CLI: `~/.copilot/session-store.db` (read-only)
- Gemini CLI: `~/.gemini/tmp/*/chats/session-*.jsonl`
- opencode: `~/.local/share/opencode/opencode.db` (read-only)

Report and capacity rendering read local files only and make no network calls. Reading these local files is what the user asked for by installing spendwatch; do not copy or upload transcript files anywhere.

## Configuration

No config file is required. Useful flags:

- `report --days N`, `--months N`, `--month YYYY-MM` — window selection (default: current calendar month)
- `report --agent <name>` — one agent (e.g. `claude`, `codex`)
- `report --project <substring>`, `--account <label>`, `--label <machine-label>`
- `report --json`, `--html [path]`, `--open`, `--brief`, `--sqlite [path]`

Optional: `DEEPSEEK_API_KEY` is only used by the opt-in `run --provider deepseek` path. Do not set it from chat.

## Verify

From source:

```sh
cd spendwatch
bun run report --brief
```

With the built binary:

```sh
bin/spendwatch report --brief
```

A successful run prints a TL;DR (total, biggest hog, top automate targets) — or an empty/near-empty report if no agent transcripts exist yet on this machine, which is a valid result, not an error. Do not fabricate sample data to make the verification look richer.

## Read next

- [README](https://github.com/edihasaj/spendwatch/blob/master/README.md) — full usage, sources, capacity dashboard, routing
- [Docker local](https://github.com/edihasaj/spendwatch/blob/master/docs/docker-local.md)
- [Usage ledgers](https://github.com/edihasaj/spendwatch/blob/master/docs/usage-ledgers.md)
