# Changelog

## Unreleased
- Send the farm router's bearer token only over https, or over plain http to a loopback or Tailscale address, and only
  to the URL named by `SPENDWATCH_FARM_CAPACITY_URL`. The address was built into the code before. Each collector machine
  that shows the Local Qwen card now needs that setting, or the Farm line is skipped with a stderr line. See
  `docs/quota-accuracy.md`.
- Refuse an imported report that has text where a figure belongs, and escape every figure on the spend pages.
- Accept push subscriptions only for the browsers' own push services (Google, Mozilla, Apple, Microsoft), and stop
  retrying a notification after 60 failed attempts.
- Read a closed Mission Runtime or OpenCode database on Linux without touching it. SQLite there created a `-wal` file
  next to it and did not remove it, and the read-only fallback never opened the file. macOS was not affected.
- Release production as a single-layer image. Every release added its layers to the last one, until Cloudflare could no
  longer unpack the image and production went down for 27 minutes. An image that cannot start is now rolled back
  automatically. See `docs/RELEASING.md`.
- Refresh a Codex login before reading its quota instead of at the same time. Whenever the access token ran out, the
  quota read used the expired one, came back 401 and left the account's reading stale for up to 20 minutes.
- Answer the upload watermark from its own index. A device with old or no session-log samples made PostgreSQL walk the
  whole quota history (35 seconds for 3.7 million rows), so the request failed after 15 seconds (SPENDWATCH-4).
- Report a lost database connection from the capacity monitor only when it lasts four polls or keeps
  returning (ten times in 30 minutes). One dropped connection
  already healed on the next poll but was reported every time (SPENDWATCH-5). See `docs/managed-database.md`.
- Read compressed `.jsonl.zst` Codex rollouts in the quota-history export, via streaming `rg --search-zip` instead of the decoded cache, so older sessions contribute again; a corrupt archive is skipped and a missing `zstd` decoder fails the export only when compressed rollouts exist. See `docs/codex-compressed-rollouts.md`.
- Report Antigravity (`agy`) usage as its own `antigravity` source instead of folding it into `gemini`. A month holding both Gemini CLI and Antigravity calls used to report as `all`, so the archive kept both the earlier `:antigravity` row and the new `:all` row and counted the same calls twice; both now archive under stable labels. `--agent antigravity` selects it on its own (asking for `gemini` alone still includes the default Antigravity homes), and a config can name an `antigravity` root — naming only Gemini roots still disables the Antigravity defaults. A speech ledger directory holding both apps' records now splits by app instead of merging into `all`.
- Skip one unreadable, truncated or malformed Codex rollout instead of aborting the whole export. The skipped file is
  named with its reason in the log, counted in the summary and on the source status, and the rest is exported. A
  skipped file never lowers a stored month. The decoder and cache faults still stop the export. See
  `docs/codex-compressed-rollouts.md`.
- Put a time at the start of every quota-read, rollout and capacity-history log line. Failure lines name the provider,
  the account and the reason; the wording scripts match is unchanged.
- Read the capacity history import line by line. A 300 MB history file used to load into memory whole; its peak
  memory is now about 86 MB instead of about 1.5 GB, with identical imported rows.
- Import monthly spend faster. Each import rewrote every month of every Mac and wrote the daily detail one row per
  statement, so the single archive transaction ran for minutes and refused other writers. An import now reads the
  archive in a few bulk queries and writes only the rows whose stored values would change, so an unchanged re-import
  writes nothing and a changed machine rewrites only its own rows. Daily rows are written in batches of 200. A closed
  month is still rewritten within 26 hours of its close, so every time zone sees it as complete. Model names with a
  lone surrogate are stored as U+FFFD and fold into one row, as before. The month card now says "Last changed", because
  an unchanged import no longer moves its date. See `docs/managed-database.md`.
- Recognise `dgx-spark`, the new opencode provider id of the self-hosted model, next to the earlier `qwen-local`.
- Count products that call a model from their own servers, as the new `products` ledger source ("Server products"), and
  price the small OpenAI models and embeddings they use. GPT-5 mini and GPT-4o mini were priced like the full models.
- Keep quota polls and sign-in states working while a large usage upload is written. Their tables now have their own
  managed lock; before, they waited for the archive's writer lock and were refused with `55P03` when an upload held it
  for longer than ten seconds (SPENDWATCH-4). The history row of a reading accepted meanwhile is kept in memory and
  written once the archive is free, instead of stalling the server. See `docs/managed-database.md`.
- Count agents and scripts that leave no session files from `agent-usage.v1` ledgers in `~/.local/state/spendwatch/usage`:
  Mission Runtime when its store is PostgreSQL, Probeport, Azure OpenAI, Oktapod, direct API scripts, and what OpenRouter
  billed without a recorded caller. AutoReview's ledger is now read from its default place. See `docs/usage-ledgers.md`.
- Price those records at the standard rates. They sum many requests, so the long-context rates were applied by mistake
  to Mission Runtime and AutoReview records. Months already stored keep their cost.
- Keep a month growing after the subscription gateway is removed. Reads without its ledger were refused for good by
  a month that held gateway-billed calls, so Claude Code and Codex stopped at the last read with the ledger. Such a
  month now takes a fuller read of all its sources together; closed months are unchanged.
- Count a Claude Code call once when its session was forked. A fork copies the earlier lines, and each copy was
  counted again.
- Count opencode calls to every provider, not only to the self-hosted model, and read the sessions in Wieldr's own
  Codex homes.
- Treat a managed writer lock held by another process (`55P03`) as temporary for every CLI command, as the capacity
  monitor already does: the command prints one retry line and exits 69 instead of reporting a crash (SPENDWATCH-3).
  Reports for real CLI failures now carry the failure category and the exact SQLSTATE or errno name.
- Stop the capacity monitor's push-alert tick from taking the managed writer lock on every poll. Before, each tick
  rewrote every weekly account's state row under that lock, so any overlapping managed writer (such as a history
  import) made the tick fail with `capacity.observe.managed-writer-deferred` (`55P03`, SPENDWATCH-5). A tick now
  first compares each window's label, reset identity and rounded remaining value with the stored row, with a plain
  read; when they all match it returns with no lock and no write. Only a real change or a missing row takes the lock,
  and it re-reads the state inside its transaction. Threshold alerts keep their exactly-once insert and a deferred
  change is detected on the next tick. Native SQLite is unchanged. See `docs/managed-database.md`.
- Read the `speech-usage.v1` ledgers the Threadvoice Mac app and the Wieldr
  server append about the speech calls they pay for, as two new sources read
  from each app's default ledger directory, `threadvoice` and `wieldr` (`studio:wieldr` as usual). Each monthly
  `speech-usage-*.jsonl` line is one provider call, deduped by its own `id`, and
  priced from a dated USD table (OpenAI TTS/STT, Gemini TTS with its 2027 rate
  switch, ElevenLabs, Google Cloud TTS/STT) that prefers provider-reported
  tokens or billed seconds over characters and audio seconds. A model with no
  confirmed price is unpriced: its row shows `unavailable`, never a free $0, and
  estimated rows say `(estimate)`. Failed `ok:false` lines count neither cost
  nor request. See `docs/app-speech.md`.
- Show how many concurrent Qwen sessions the DGX farm can run right now on the
  Local Qwen card. `capacity-current --provider local` reads the farm router's
  `GET /v1/capacity` once per run (5-second cap, bearer token from
  `~/.local/state/dgx-qwen/token`, never logged) and the card gains one compact
  line: `Farm: 3/8 busy · 1 waiting · 33 tok/s per stream`, optionally suffixed
  with the routed scheduler's worker limit from `sources.qwen.reserve_slots`.
  The figures are farm-global, so merging machines keeps the newest reading and
  never sums; a reading older than 12 minutes (two missed 5-minute collector runs)
  renders `not current`. Any farm
  failure — no token file, network error, non-200, bad JSON, missing `routed` —
  only omits the line and never fails the card. See `docs/quota-accuracy.md`.
- Credit each Antigravity (`agy`) call to the account its own process was signed in as at the call's time. Before, every
  call in a conversation store was attributed to the account the sign-in file names today, so a T3 profile swapped
  between accounts moved its history (a 3-day Gemini report showed 457 calls under `edi@joinfella.com` that ran as
  `edihasaj@gmail.com`), and a direct `agy` run that signs in through the keychain has no file to name its account, so its calls read as
  `Unknown Google account`.
  The account now comes from each process's own log (`acp-server-*.log` for T3, `cli-*.log` for direct runs): the
  `authenticated successfully as` line opens a window that runs to the process's last line. Parallel processes go to the
  log that names the conversation. A call no log covers keeps the old account. See `docs/gemini.md`.
- Stop capacity polls from failing with `55P03` while a large history import runs on the managed database. Each
  uploaded history file used to commit as one transaction, and that transaction held the shared writer lock for its
  whole duration. A capacity poll waits at most ten seconds for that lock, so a long import rejected polls and
  produced `spendwatch.http.failure` reports (SPENDWATCH-4). Imports now commit in chunks of about 2,000 window rows,
  so a poll waits for at most one chunk. A retried import still reaches the same history, because repeated samples
  are ignored. A file that fits in one chunk still commits or rolls back as a unit.
- Show a swapped or signed-out T3 Antigravity profile on the hosted Capacity page without a collector. The Gemini poll
  on a Mac that holds the profiles now reports each pinned profile's sign-in state to the poll coordinator
  (`POST /api/capacity/poll/signin`) on its two-minute cadence, and the page turns a fresh state into the same banner
  and card as a collector notice: `T3 is running as <address> — sign in again`, or `Signed out — sign in again`, with the
  exact `spendwatch antigravity-login --profile <name>` command. A correct sign-in reports `healthy` and clears it, for
  its own device only. The state carries only the provider, device label, profile, pinned and observed addresses, the
  state and a timestamp; the coordinator refuses anything else, and a state older than ten minutes is ignored.
- Detect a T3 Antigravity profile whose running sessions authenticate as another account, even when its sign-in file
  names the pinned one. `agy` reads the shared login keychain before the profile file, so the swap can recur at the next
  T3 start after `antigravity-login`. The newest recent `acp-server` log (six hours, last 256 KiB only) names the account
  the sessions run as, and that is reported through the same notices, banner and card.
- `antigravity-login` now cancels on SIGTERM and SIGHUP as it does on Ctrl-C, exits promptly after an early refusal from
  agy instead of waiting out `--timeout`, and says when the profile was updated but its pin was not written.
- `antigravity-status` exits 0 whenever it could judge the profiles; a pin that cannot be written is named on stderr. Collector-published Gemini notices for the
  same profile and account are superseded by a fresh coordinator state. See `docs/quota-accuracy.md`.
- Stop a Gemini Secondary profile from merging into another Google account. `agy` reads one login-keychain item
  shared by every T3 Antigravity profile before the profile's own file, so a refresh could write Edi's Primary login
  into the Secondary file, and Spendwatch keyed the two profiles together by email with no word about it. Each
  profile is now pinned to the account it was first seen with (`~/.local/state/spendwatch/antigravity-profiles.json`,
  addresses only), and a profile signed in as another account is held back from the scan. The Gemini card for the
  expected account says `Signed in as <address> — sign in again` instead of `Not current`, and the dashboard names the
  command that fixes it.
- Add `spendwatch antigravity-status [--json]`, which lists each Gemini Primary or Secondary profile signed in as
  another account, or pinned with no readable sign-in, as `authentication-required` records. It reads local sign-in
  files and pins only and never contacts Google. The Gemini collectors publish these records with their own device,
  and `export.sh limits` includes them. They are published even when the Gemini quota read itself fails.
  `capacity-current --provider gemini` prints quota rows only again; a swap is named on stderr.
- Add `spendwatch antigravity-login --profile primary|secondary [--expect EMAIL] [--no-open] [--timeout SEC]`. It signs
  one profile in again through the official `agy` in a disposable home with a stub keychain, pastes back a callback
  URL only when it matches agy's loopback listener, writes the new sign-in to that profile only when it belongs to the
  expected account, pins it, and removes the agy child and the home however it ends. The profile file and pin are
  unchanged on any refusal. See `docs/quota-accuracy.md`.
- Fit the whole Capacity board on a 14-inch or 16-inch MacBook screen. Quota windows in one card now
  sit side by side, a card with three or more windows (Gemini Primary) spans two columns, cards in a row
  share one height, and the remaining-percentage figures are larger.
- Place Gemini Secondary on the spare-account row after Claude Tertiary and Codex Tertiary.
- Stop paging on routine archive reconnects. `spendwatch.cli.archive-unavailable` was reported once per
  CLI process, about once a minute, so a single reconnect blip became a GlitchTip warning. The CLI
  now keeps a consecutive-failure count in `$SPENDWATCH_SERVER_ROOT/.archive-outage.json`, reports
  from the third consecutive transient failure and then at most every 30 minutes, and clears the
  count after a command that opened the managed archive completes. The retry line and exit code 69
  are unchanged. See `docs/managed-database.md`.
- Count Antigravity CLI (`agy`) sessions in Gemini spend. `spendwatch report --agent gemini` ignored
  them entirely — a week of `agy` turns read as $0.007 while dozens of conversations sat unread. Each
  `conversations/<uuid>.db` under a T3 Antigravity provider directory or `~/.gemini/antigravity-cli`
  is now opened read-only (copied to a private `/tmp` directory first when its WAL needs replay), its
  `gen_metadata` generations become `api` events with fresh input, cache-read and output tokens split
  apart so the cache is priced cached, timed by their steps, projected from the conversation's
  workspace, and named by the sibling `antigravity-oauth-token` account. Models `agy` names
  (`gemini-4-neon`, `claude-*`, `gpt-*`) pass through to pricing; the unknown fall to the Gemini
  default. See `docs/gemini.md` for the protobuf field mapping.
- Stop GlitchTip SPENDWATCH-5 (`spendwatch.monitor.failure`, 6,191 events) flooding itself. A contended
  monitor failure — the capacity writer holding the lock, which `observe` is built to expect — now reports at
  most once per 30 minutes for a stage and category, across successful ticks as well as within one episode.
  Before, every lucky poll between two blocked bursts ended the episode and re-armed the escalation, so one
  sustained `55P03` produced a report every eighth poll at the 15-second interval, about 720 a day. The fault
  is never silenced: after the window a still-failing monitor reports again, and every blocked burst still
  writes its privacy-safe line to stderr. A genuine defect (a malformed capacity file, a missing table) is
  unchanged and still reports at once when a good tick separated the two occurrences.
- Answer the first dashboard read after a lost database connection instead of failing it. The capacity page,
  `/api/managed-health` and `/api/managed-watermark` retry once on a fresh connection when the socket died. A
  temporary database state (lost socket, statement timeout, writer lock) now answers 503 with `Retry-After` and sends
  one `spendwatch.http.failure` report per route and outage, with a 30-minute reminder, instead of a 500 and a report
  per request. Every HTTP report now carries the route, category and exact SQLSTATE; genuine defects still answer 500
  and report every time. Before, GlitchTip SPENDWATCH-4 held 15 GET events tagged only `ManagedDatabaseError`.

- Stop macOS's "A keychain cannot be found to store 'antigravity'" dialog, which the Gemini quota refresh raised every
  five minutes on the collector Mac. The disposable home `agy` refreshes in now has a read-only stub keychain of its
  own, so the keychain save fails at once and the token stays in its file. The user's keychains are never touched.

- Start the spare accounts (Claude Tertiary and Codex Tertiary) on a row of their own on the
  Capacity page, so a four-column screen reads primaries and secondaries, then Gemini,
  OpenRouter and Local Qwen, then the two spares.

- Capacity monitor reports now distinguish a declined shared writer lock from a
  PostgreSQL statement lock failure. Both retain the existing reporting cadence.
  The managed contention tests can start their own disposable PostgreSQL fixture.

- Bring back the Gemini card's "Claude & GPT models" pool, now that GateFox serves Claude
  Opus 5.5, Claude Sonnet 5.5 and GPT-OSS 120B through Antigravity, and show both pools as
  bars. Add a weekly estimate: Google publishes no weekly limit, so each snapshot carries a
  seven-day ledger of five-hour windows, and the card adds them up ("This week: Gemini 1.4
  windows"). A spent pool whose reset is past one window reads "Weekly limit reached", and
  the ledger records how much it took to get there.

- Tidy the Gemini card and reorder the Capacity cards. The card now shows only the
  Gemini pool: the Claude and GPT allowance in the Antigravity plan is real but unused
  by GateFox. An untouched pool says "Timer starts on first use" instead of a reset that
  stays five hours away, a lone row no longer repeats its percentage or its group
  heading, and a one-allowance card is just its headline. Cards now run Claude Primary
  and Secondary, Codex Primary and Secondary, Gemini, OpenRouter and Local Qwen, then
  Claude Tertiary and Codex Tertiary.

- Stop a quota card from freezing as "not current" when the Mac that wins the shared
  poll keeps failing. The coordinator backed off for up to hours and every other Mac
  showed its old snapshot. A Mac without a lease now reads the account itself once the
  newest known snapshot is over 15 minutes old (once per 15 minutes, hourly after a
  rate limit), and a Codex email signed in to several homes falls back to the next home
  when one login fails.

- Show the Gemini quota card for GateFox's Antigravity sign-in. Google moved Google AI
  subscriptions to Antigravity CLI, and the collector still read the Gemini CLI's
  `oauth_creds.json`, so no Gemini card appeared. It now reads
  `.gemini/antigravity-cli/antigravity-oauth-token`, asks Code Assist's
  `fetchAvailableModels` for the per-model quota, and shows two rows, "Gemini models"
  and "Claude & GPT models", with their five-hour resets. An expired token is refreshed
  by running `agy models` in a disposable home that is deleted afterwards; the
  gateway's sign-in file is never written.

- Name Codex accounts by their profile instead of their position. With three signed-in
  Codex accounts, the card order followed email, so the Business account became
  "Codex Secondary" and the personal account "Codex 3". The collector now reads the
  `~/.codex-<name>` directory and sends it as the account's profile, so `~/.codex-secondary`
  is "Codex Secondary" and `~/.codex-tertiary` is "Codex Tertiary", as Claude cards already were.

- Keep a Claude account's credit figures visible after its allowance runs out. When
  extra usage is exhausted, Anthropic's usage endpoint stops returning the credit
  blocks, and the card lost its credit line entirely. The collector now marks that
  reading exhausted, the poll store carries the last known cloud-credit and extra-usage
  figures forward with the time they were read, and the card shows them as exhausted
  ("Extra usage exhausted: $1,500.00 / $1,500.00 used, last seen 2026-11-24"), or
  "Credits exhausted" when no earlier figure was recorded. Live figures always replace
  the kept ones. A shared coordinator must be redeployed to carry the figures across
  Macs; a Mac that has not seen them before the block disappeared cannot recover them.

- Keep the capacity monitor responsive when another PostgreSQL writer holds the
  shared advisory lock. The monitor defers observation until its next poll
  and leaves alert state intact. During a failure episode, each stage reports
  its first failure, with contention escalating after four observations of
  that stage and one reminder per 30 minutes of continued failure. Reports
  identify the stage, error class and safe code without exposing raw errors.

- Stop paging on a briefly unreachable managed archive. A `report --sqlite` (and the
  other managed archive writers) that could not reach PostgreSQL reported
  `spendwatch.cli.failure` and rethrew a raw crash, so a routine reconnect looked like
  a production defect. The CLI now degrades only what the managed layer can *affirm* —
  a bounded connect or query wait that elapsed, a send or consume that died on an
  already authenticated connection, or a connect libpq's own diagnostic reports as
  refused or reset against the configured endpoint. That run writes one line carrying
  only the SQLSTATE, keeps one `spendwatch.cli.archive-unavailable` warning visible, and
  exits 69 so the next scheduled run retries. A wrong credential, a missing password, a
  refused SSL policy, an unverified certificate or an untranslated host is a real
  configuration error and still pages exactly as before, and native SQLite is unchanged.

- Bill Gemini. Turns a gateway `gemini-subscription` provider served are now
  their own agent, counted once from the gateway's month ledger — credited to
  the active Google account of the provider's `geminiHome`, and deduped against
  the Codex rollout that proxied the same turn by its marked response id. The
  CLI's own sessions under `~/.gemini` are read directly (its re-appended
  messages count once per call id, its thinking tokens are billed with its
  answer, a subagent's own transcript is collected once and shown as delegated
  work, and the older whole-document `.json` session is read too), since a
  gateway-routed session leaves no home behind to read. A subscription is not
  billed per token, so the current Gemini models carry Google's public list
  rates as an API-equivalent estimate; `docs/gemini.md` covers the record
  format and the account naming.

- Show the Gemini quota. `capacity-current --provider gemini` asks a signed-in
  account for its own allowance through the same Code Assist call the official
  Gemini CLI makes, and the capacity dashboard renders one row per model
  allowance under a Pro-versus-Flash headline. Collection is opt-in by presence:
  no stored sign-in means no card and no request, a credential file that is a
  link, foreign-owned or group-readable is refused at open rather than read, and a
  refreshed token lives in that one call's memory alone because the gateway
  keeps ownership of the file. Only the model aliases the CLI itself folds collapse
  onto one allowance, so two Pro versions stay two rows, and a stored snapshot is
  re-checked on every read so a figure or a label from another machine cannot reach
  the card. `docs/quota-accuracy.md` covers the nominal cycle and the polling.

- Fixed Spendwatch freezing a Mac. Each report and Local Qwen 30-day refresh
  decoded every compressed Codex archive into a new temporary folder and then
  deleted it. On Studio that was about 20 GB written per refresh, every 30
  minutes, which stalled the disk until macOS's logging watchdog restarted the
  Mac. Archives are now decoded once into a private cache at a capped write
  rate. Later runs reuse the cache without writing.

- Made the alert push store replace its database connection after a dead managed
  PostgreSQL connection, as the quota coordinator already does. Before, a single
  transport failure left background alert checks and subscription requests
  failing until the container restarted. Only a transport failure triggers a
  reconnect; ordinary errors and native SQLite behave as before. A notification
  sent just before a failed "sent" write is sent once more on the next check.

- Fixed Claude and Codex quota cards staying "Not current" on the hosted
  dashboard until the next daily sync. The managed server kept one database
  connection for the shared poll coordinator and never replaced it after a
  failure, so every collector claim returned HTTP 400 and the collectors served
  their stale cache. The coordinator now opens a fresh connection after any
  database failure, and reports database failures as HTTP 500 instead of
  blaming the request. Malformed requests are still HTTP 400.

- Removed the Grok capacity card and `spendwatch account add grok`. Stored Grok
  readings from older collectors are ignored. Past Grok spend in reports and
  session history is unchanged.

- Kept accepting recorded Copilot and Grok capacity history on import. Only the
  live cards and collection were removed.

- Removed the Copilot capacity card, its monthly budget and budget alerts, the
  GitHub usage read, and `spendwatch account add copilot`. Stored Copilot
  readings from older collectors are ignored. Past Copilot spend in reports,
  session history and gateway rows is unchanged.

- Fixed decoded Codex archive snapshots filling the disk. A run that crashed or
  was stopped by its timeout left its temporary `spendwatch-codex-zstd-*` folder
  behind, several GiB each; Studio collected about 235 GiB in a day. Each folder
  now records its owner, and every run removes folders whose owner has exited.

- Added `capacity-current --provider local` (and `copilot`, `grok`, `qwen`) so
  the Copilot, Grok and Local Qwen cards can be refreshed as often as the Codex
  and Claude quota cards instead of only with a full report export. The 30-day
  totals are cached for 30 minutes so frequent refreshes read only the last day.
  Copilot readings are cached for 15 minutes and back off from 30 minutes to 4
  hours after a failure, so several machines cannot hit GitHub's rate limit.
- Stopped double counting older forked Codex subagent rollouts. Turns whose id
  the actual parent rollout also opened are skipped; child-only turns still
  count, and a fork without a readable parent is counted whole with a warning.
  A context-only paginated rewrite yields to its complete legacy original, and
  duplicate copies that differ only by a turn label, extra user or developer
  messages, or repeated usage readings no longer block selection. Thanks to
  @edihasaj for the Studio history investigation.
- Fixed missing Codex history from compressed native archives and reconciled
  plain and compressed rollout copies before counting usage. Trusted captures
  remain available when a replacement has unresolved coverage, with separate
  downloads for comparison. Retained isolated Claude clients now contribute
  their recorded usage without inferring a historical account from today's
  login.
- Corrected Codex account history using matching gateway evidence and reduced
  managed capacity query work so incoming snapshots can keep up. Thanks to
  @edihasaj for reporting and investigating the accounting discrepancies.

- Added optional managed PostgreSQL serving and independently verified history
  archives while retaining native SQLite for the local CLI. Thanks to
  @edihasaj for the database migration and recovery qualification.

- Add Mission Runtime and AutoReview as sources. Both agents leave no transcripts, so Spendwatch reads the `agent-usage.v1` records they write about their own usage (`src/agent-usage.ts`): gross input minus cached and cache-write tokens is the uncached input, output already includes reasoning, and a reported `cost_usd_micros` is the call's cost. Each attempt and model is one call, so a rewritten (larger) record replaces the last read and is never counted twice.
  - `mission` reads the `usage:*` rows of `mission_run_outputs` in Mission Runtime's authority SQLite store, read-only (`~/Projects/mission-runtime/.mission-runtime/authority.sqlite`, `$MISSION_RUNTIME_DB_PATH`, or a `mission` config root), with the run's repository as the project (only `json_extract` of the repository key is read from the spec). A store with no `-wal` (Mission Runtime removes it on a clean close) is opened as immutable, and a store that exists but cannot be read is reported as a note instead of nothing. A Mission Runtime record is dated at the run's start (`mission_runs.created_at`, else its last update), so an attempt running past the 1st stays in one month and a history archive does not count it twice; the window still selects rows by last update. `autoreview` records are dated at their last update. `autoreview` reads a JSONL job ledger named by an `autoreview` config root, the last line of an attempt winning; it has no default location, and `--agent autoreview` without a root says what is missing. Both honour `--project`.

- Count Harness Gateway Messages usage once. From gateway 0.4.4 the gateway also serves native Anthropic Messages clients such as Claude Code, and it marks those calls `msg_gl_<id>` instead of `resp_gl_<id>`. Spendwatch knew only `resp_gl_`, so it ignored every Copilot and Claude-subscription ledger row written for a Messages call, and it priced Claude Code's transcript copy of the call as ordinary Claude usage, under the wrong vendor and without Copilot credits.
  - Both prefixes are one marker family, each followed by the same gateway request id, and either is accepted wherever a marked id is matched: the ledger's billed rows, Codex records, Claude Code transcripts, and the settling of several Macs' reports.
  - A Claude Code message whose `msg_gl_` id this Mac's ledger holds is dropped from the Claude transcript, and the ledger row bills it with its vendor, model and Copilot credits. The message's lines wait for the row as a Codex record does, counted from when the line was read rather than from its stamp (Claude Code writes a reply's lines when the reply ends but stamps each with the time its block began, up to a minute earlier), so `watch` and a report bill each call once even when the transcript is read before the gateway appends the row, and a row that lands late never bills a call the transcript already billed. A message that no ledger on this Mac holds is still priced as Claude usage, labelled `<model> (gateway-routed, not in this Mac's ledger)`, and it is taken out wherever its report meets the report of the Mac that served it.
  - A `msg_gl_` row is matched only by its id, never by model, tokens and time, so a Codex `token_count` is never dropped against the row of a Claude Code call.
  - A Claude Code transcript that `--project`, `--account` or an `--agents` subset leaves out is still read for its ledger decisions, as a Codex rollout is, so a filtered report bills a late `msg_gl_` row the same way as the full report. `src/sources.ts` moved its gateway helpers into `src/gateway-sources.ts`.

- Count a turn that a subscription gateway routed once, on the Mac whose gateway served it. The gateway bills a Codex turn on a Copilot or Claude subscription while the Codex rollout records it again, so a routed month read high by exactly the turns the subscription paid for.
  - Spendwatch reads the gateway's month ledger, `<state>/usage/usage-YYYY-MM.jsonl`. The state directory comes from a `gateway` root in an explicit config, `$SPENDWATCH_GATEWAY_STATE`, or the gateway config's `stateDirectory` (resolved as the gateway resolves it; `$SPENDWATCH_GATEWAY_CONFIG` names another config, and the gateway's own `$GATEWAY_CONFIG` is deliberately ignored). `SPENDWATCH_GATEWAY_SOURCE=off` skips it, and an explicit config enables it only with a `gateway` root. Month files are picked by UTC month, as the gateway names them, plus the 30-second claim window before the period.
  - A gateway row with a `resp_gl_*` response id is the billed record. A rollout record with exactly that id is dropped when this Mac's ledger holds the row. A marked record no ledger on this Mac holds is kept in Codex as `<model> (gateway-routed, not in this Mac's ledger)`, and the report says so. Because the gateway appends its row just after the response ends, such a record (and a `token_count` that could match a billed row) first waits for the row: `watch` checks it on each tick, a report reads the rows appended since it loaded the ledger, and only a call with no row within 30 seconds, or at the end of a report, is billed from the rollout. A row that arrives later never bills it a second time.
  - A Codex report lists each marked call it kept by its gateway request id, and a Copilot or Claude report lists the ids it billed from its ledger. Where several Macs' reports meet — `report --input`, the reports and monthly history of the spend archive, and `spendwatch tokens` — a client's call that a serving Mac's report billed is taken out of the client's Codex totals, model, account, project and daily token rows, so it is counted once, on the serving Mac. `report --json` passes the reports on unsettled, and a client turn that no collected report billed stays in Codex.
  - Telemetry rows are the gateway's one-time import of its history from before the ledger existed. A `session: false` row counts directly. A `session: true` row counts once a rollout claims it, with the same model and the same gross input and output tokens within 30 seconds, and the rollout's copy is dropped. `--agents claude` and `--agents copilot` still read the Codex rollouts for those claims, and an `--account` filter keeps them. Rows are keyed by `host:requestId`, and the gateway's own row wins over its telemetry echo.
  - Copilot rows cost `nanoAiu / 1e11` dollars and are labelled `(partial credits)` or `(unpriced)` when the credits were partial or missing; imported rows add `(telemetry backfill)` and keep the credits they carry. Claude rows are priced from their tokens under the model alias. Codex and self-hosted rows are ignored. Gateway rows appear in the Claude and Copilot tabs under the `gateway` project, under the account the provider signs in with (its `authDirectory`, or the default login), one stream per account. The account-wide Copilot meter is unchanged and stays the only Copilot total.
  - The spend archives record `observed_calls`, `routed_calls` and `ledger`. A read replaces a stored month only when it observed at least as many calls and billed at least as many routed calls through a ledger, so a deduped month keeps its full month, and a read with the source switched off or a pruned ledger month cannot bring routed turns back into Codex. The first time a month's Codex, Claude and Copilot reports take a read with routed calls while any of them holds a read without the ledger, they change together or not at all, and a refused read leaves the daily token rows alone. A month whose every call was routed (`calls` 0, `observed_calls` above 0) is archived and kept in the multi-month `--json` payload. Archives written before these columns still load.

- Bill every routed call exactly once in `watch` and in a report, also for `token_count`-only rollouts, calls whose tokens match, and rows that arrive more than 30 seconds late. A claim now takes the free ledger row nearest in time to the call, not the oldest in the window, and when every alike row is taken the calls standing on them step to another free alike row to leave one, so a call another Mac's gateway served no longer takes the row of a neighbour with the same tokens and leaves the neighbour billed twice. A call newer than the ledger read now asks the ledger for the rows appended since before it claims one, as it already did before being billed. A marked record dropped on the strength of its row now holds that row, so a `token_count` of the same size from another Codex build on the same Mac cannot be dropped on it too. `watch` reloads the ledger on every tick, and each rollout used to replay its earlier decisions only when that rollout was read, so the rollout read first could take a row another rollout's earlier call held and leave that call billed twice or not at all. A decision now remembers the row it held and its place among all decisions; every tick replays all of them together, in that order and on those rows, before any rollout reads a new line. A ledger or Copilot session stream now replaces what the last poll folded instead of adding to it, because a row can stop billing once a rollout's bill covers it. Seeded fuzz tests (hundreds of worlds per mode, for `watch` and for a report) pin it. A native Copilot session store is read once per tick for each session's version and events together, and its sessions 50 at a time, because the table has no index on the session: a store of 1,000,000 rows in 1,000 sessions took 60 s to read and 29 s per idle `watch` tick, and takes 3 to 4 s to read the first time (see the entry below for the idle tick). A store that cannot be read at a poll is skipped until the next one instead of stopping `watch`. Every test now makes its temporary directories through the shared helper, so a run of the suite leaves none behind (the note two entries below held only for the test files already converted).

- Bill every routed call once under the worlds that a seeded fuzz of whole Macs found, and say plainly what no ledger can tell apart. The fuzz (`test/gateway-fuzz-macs.test.ts`) runs one or two Macs, each with a records build and a token_count build of Codex, a gateway that writes rows late or never, a history import that echoes some calls, and forked rollouts, over many ticks of `watch` and mid-run reports; 81 to 241 of every 300 of its worlds failed before, and none of 16,000 does now.
  - A marked record whose row a `token_count` of the same size already stands on is billed as the plain call it is, without the gateway's id and without the label, so that settling reports against each other no longer takes it out against the very row that bills the other call (a `token_count` read before the record made one bill of two calls).
  - A fork's dropped and billed copies of one response keep their one bill when an alike call looks for a row: a search that fails now puts every row back exactly as it was, where it used to clear the mark that the billed copy had left. A response recorded in two rollouts is billed once even when neither copy found its row in time.
  - The search for a row to give a call has no limit of 100 rows any more, so a chain of alike calls longer than that no longer leaves a call billed twice, and it keeps its own stack, so a chain as long as the run does not overflow it. A search that fails remembers the rows it looked at until the ledger gains a row, so calls that find none do not each walk the same chain (100 such calls over 5,000 alike rows take 14 ms; each would take 10 ms without the memory).
  - `watch` bills a routed Copilot or Claude call when the ledger had no row for the account at the start (it used to show it in neither tab, and Codex dropped its own copy), and tags its reports as read from a ledger once the ledger exists.
  - A `token_count` whose own row has not landed takes a billed row before a telemetry row of the history import, and `watch` hands it to the best row again on every tick, so a history row near it no longer bills the call a second time when its own row lands.
  - A rollout that Codex files away outside the roots a config names keeps its decisions in the reloaded ledger, and the calls it left waiting for a row are still decided, so a row that lands later no longer bills a call again and a call waiting when the file moved is no longer lost.
  - The gateway's own row that replaces the telemetry echo of a call a claim already holds keeps that claim on the next tick, and the claim can still step aside for the call's own record.
  - An idle `watch` tick reads nothing from a native Copilot session store that has not been written to for two seconds (by its size and modification time and those of its write-ahead log): 3 s per tick for 1,000,000 rows in 1,000 sessions became 15 ms, and 300,000 rows went from 1 s to 15 ms. A session store whose read failed is read again, as a batch, by the next session instead of by a full scan for each.
  - `bun run build` removes the `.*.bun-build` staging files that `bun build --compile` leaves in the working directory (nineteen of them, about 68 MB each, sat in a checkout). It removes only the ones that build made.
  - The README lists the cases the ledger cannot resolve without an id on the call: a `token_count` whose own row is not in this Mac's ledger can stand on the row of an alike call, which is short by one until that call's record is read, or for good where its record is on another Mac's report; a `token_count` another Mac in the set served is billed by both Macs; and a report read while a new ledger imports its history can bill a `token_count` by an imported row and by its own. The fuzz allows exactly these and fails on anything else, and `SPENDWATCH_FUZZ_SEED` and `SPENDWATCH_FUZZ_SEEDS` replay one seed or hunt through more.

- Make the gateway ledger count each routed call once under every ordering of a read. A call a rollout billed because its ledger row had not landed yet is remembered by the ledger of that read, so a row that lands before a later rollout finishes is matched to it instead of being billed a second time (including a `token_count` with no response id). `watch` leaves a call younger than 30 seconds waiting on its first read too, draws nothing on a tick that finds nothing new, keeps routed Claude turns in the totals under `--project`, and prices `cache_write_input_tokens` of a `token_count` as cache writes. The spend archive leaves a month's daily rows alone for any read whose routed calls differ from the stored one, also when it routed more but observed fewer.

- Settle a routed call the same way however the run is limited, and refuse ledger rows no gateway wrote. A row that lands while the rollouts are read is now taken in for every vendor, so `--agents codex` no longer bills a Copilot call as `(gateway-routed, not in this Mac's ledger)` that the full report drops; a read that outlasts the 30-second claim window checks for the row before billing a call that has waited it out; and the gateway's own row for a call the ledger held only as a telemetry echo replaces the echo. A ledger row with a negative, fractional, infinite or absurdly large token count, no request id, or a time no date can hold (one such row made `watch` throw) is dropped, a cache count above its input is capped at it, and a negative or out-of-range credit figure leaves the call `(unpriced)`. `watch` now notices a ledger row rewritten in place at the same length, and also draws nothing on a tick that finds a native Copilot session store unchanged (a new row or a finalized charge still redraws). `SPENDWATCH_CLAUDE_ACCOUNT` joins `SPENDWATCH_COPILOT_ACCOUNT` to name the account outright, and an explicit config now decides where Gemini logs are looked for, as it does for every other agent; the test suite uses both, so it reads no real login or `~/.gemini`, and no longer leaves its temporary directories behind.

- Count Codex calls per response, for every user. Calls are read from `token_usage_record`, one per `response_id`, falling back to `token_count` for rollouts without records. A `token_count` that repeats the previous one is no longer billed twice (about 6% fewer calls on one month with no gateway at all), and `cache_write_input_tokens` is priced as cache writes instead of input. Rollouts in `~/.codex*/archived_sessions` are read too, once per rollout name. A forked rollout keeps its own provider, model and session id instead of its parent's, so each fork counts as its own session (one October rose from 382 to 453 sessions, with calls and cost unchanged).

- Keep `watch` correct as files grow. A rollout keeps its parser state across ticks, including after Codex moves it into `archived_sessions`, so a turn written after the first tick is still recognised as routed and a moved rollout is not read again from the top. `--account` and `--project` apply on every tick, lines written after `watch` started are counted, and a line still being written when it started is read whole once it is finished.

- Fit the capacity page to phone screens. Below 480px the source list is now a two-column grid with the device name above its status, so stale labels no longer wrap at different points. The last cell of the pace legend now spans the full row instead of leaving an empty cell. The Cycle column in each utilization card gets the most room, because it holds the longest value. On wider screens, a long "Updated … · device + device" line no longer squeezes the account name and email into a one-letter column. That line now wraps, and the source list wraps inside its row instead of pushing the page wider than the window.

- Track pi and oh-my-pi alongside Claude Code, Codex and Grok. Sessions are read from `~/.pi/agent/sessions` (or `$PI_CODING_AGENT_DIR/sessions`) and `~/.omp/agent/sessions`; oh-my-pi is a fork that keeps pi's format, so one parser reads both. Every assistant message carries the usage of its own model call and is billed on its own, as are calls made outside the conversation: cache warming, compaction and branch summaries, and oh-my-pi's `model_usage`. Branching keeps abandoned paths in the file, and those calls were paid for too, so they count. The project comes from the cwd in the session header, because the folder name flattens every separator to `-`.

- Price self-hosted models at zero on purpose. `qwen3.8-flash-next` served by vLLM on your own hardware has no per-token bill; it was already free as an unknown model, and is now listed so the zero is deliberate. Its tokens still count.

- Keep the Add account panel closed once it is closed. A sign-in link or a cross-page Add account link leaves `#setup` in the URL, and the panel reopened on every later load however many times it had been dismissed. Closing it now clears that hash, so only an explicit click reopens it.

- Read the Claude credential that a login actually wrote, not whichever Keychain item matched first. Claude Code leaves the previous item behind when it re-creates one under a different account name, and `security find-generic-password -s "Claude Code-credentials"` returns an arbitrary match: an orphan whose token expired on 9 September shadowed the live credential for a week, so every capacity read came back HTTP 401, the card sat on a sign-in banner, and the account finally aged off the dashboard altogether. Every item for the service is now read and the unexpired one with the furthest deadline wins, falling back to the plain lookup when the Keychain cannot be enumerated.

- Name a project from the working directory the session recorded instead of the folder Claude stored it under. That folder name has every `/` flattened to `-`, so one project arrived under several names — `tg/payroll-backend` and `tg-payroll-backend`, `dayshape/dayshape` and `dayshape-Dayshape` — and its spend was split between them. Every parser now shares one naming pass: a path stops at the checkout that contains it — located by its `.git`, so `spendwatch/src` is `spendwatch` while `oss/paseo-baseline` keeps both segments — worktrees collapse into the directory holding them rather than inventing a project per generated name, scratch under a hidden directory is credited to the repository around it, dated scratch to the tool that made it, every temporary directory becomes a single `/tmp` entry, a directory stamped with an epoch (one run of a tool, named afresh each time) becomes a single `~/scratch` entry, and spellings differing only in case are folded together since the filesystem never distinguished them.

- Keep an all-time spend archive rather than only the months still on disk. Each recorded month now also stores where its tokens went, so a month card shows who spent it and which projects it went to, and the History tab leads with the all-time token and cost total. `--months N` backfills as far back as the transcripts reach; a month holds the agents whose transcripts still existed when it was first recorded, which is stated on the page rather than implied.

- Reset spend with the calendar month and keep every closed month. A report covers the current month by default, `--month YYYY-MM` reads a past one, and `--days N` still gives a rolling window. The History tab lists one collapsed card per month with its tokens, estimated cost, calls, sessions, and per-machine breakdown, so an expensive August stops inflating a quiet September.
- Window turns by their own timestamp instead of the mtime of the file holding them. Sessions are found by file mtime, so resuming an old session pulled every turn it ever recorded into "the last 30 days" — a 30-day total could quietly cover 37 days of work. `--months N` now also folds several months out of a single pass, and each report records the month it belongs to so per-machine exports merge into the right one.

- Refresh the Claude OAuth token instead of waiting for a human. The access token lives eight hours and no collector host runs Claude Code, so the capacity card reliably died within a working day and only a manual `claude login` brought it back. Reads now refresh ahead of expiry, retry once after a 401, and persist the rotated credentials atomically. Credentials written without an `expiresAt` are treated as due, which is the shape that used to go stale unnoticed.
- Report why a Claude capacity read failed instead of returning an empty array. An expired token, a rate limit, and a transient fault were indistinguishable, so an account that needed re-authentication looked exactly like an account that was never configured. `capacity-current --provider claude` now names the reason on stderr, and an expired token raises the existing sign-in banner rather than letting the card drift into "Not current".
- Fall back to the macOS Keychain when `~/.claude/.credentials.json` is present but blank. Claude Code leaves that husk behind after moving the secret to the Keychain, and preferring the file whenever it merely existed dropped the account with no usable token and no explanation.
- Show Grok on the capacity dashboard after the Lokai routes. Grok Build reports no quota and no balance, so the card reports what was sent over a rolling 24 hours and 30 days, priced at published list rates as an API-equivalent estimate rather than billed money, and stays out of the utilization planner.
- Track Grok CLI spend alongside Claude Code and Codex: read `~/.grok/sessions/**/updates.jsonl`, attribute tokens to the prompt that caused them, and break the run down by tool, shell command, project, and model. `~/.grok-*` profiles and the account email are picked up automatically, and `spendwatch account add grok --name <profile>` connects another one.
- Read live Claude capacity through the account's own OAuth usage endpoint (`capacity-current --provider claude`), removing the third-party menu-bar dependency that could silently freeze Claude windows on an old snapshot.
- Measure the recent burn rate inside the current quota cycle and compare it with the rate the remaining allowance affords, so a burst is visible while there is still time to slow down. Each window now shows its pace, its budget multiple, and how long before the reset it runs out at that rate.
- Never present an expired or unrefreshed quota sample as current capacity: the dashboard labels it "Cycle ended" or "Not current" with the last reading and its age, the terminal summary matches, the utilization planner stops pacing it, and `guard` returns `unknown` instead of `ok`.

- Fill the Copilot budget track solid red once the monthly ceiling is passed instead of draining it to an empty line.
- Report Copilot overspend past the monthly ceiling instead of clamping it, and alert on the monthly credit budget at the same 30/15/10/5/0 steps as weekly quota.
- Pace Copilot against a manual monthly ceiling of 40,000 AI credits for $400 ($0.01 per credit, overridable) and drop the per-seat shared-pool and promotion maths.
- Remove the private dashboard hostname from the public Chrome extension, add origin-scoped URL configuration, and enable repository security automation.
- Add a 90% utilization planner for subscription-backed capacity, excluding PAYG API balances from subscription sizing.
- Match Chrome's native dark bookmark bar and menu typography, sizing, colors, and surfaces.
- Show the Chrome profile's Bookmark Bar on the extension New Tab page.
- Add a self-recovering Chrome New Tab extension for the private capacity dashboard.
- Hide the alert test control after the first verified push delivery.
- Show provider-aware sign-in links when a collector reports expired authentication.

## 0.3.0 — 2026-08-12

- Add preview-first, verified archives for capacity history older than 365 days.
- Add additive, idempotent restoration from compressed SQLite archives.
- Keep archives mode 0600 and preserve them independently from the compact live database.

## 0.2.0 — 2026-08-12

- Add evidence-driven Luna, Terra, and Sol routing previews.
- Add routed task execution through Codex with deterministic verification and escalation.
- Add opt-in, read-only DeepSeek V4 Flash execution with safe repository tools.
- Add local SQLite decision/outcome telemetry, shadow routing, task-cost estimates, and historical policy evaluation.

## 0.1.0 — 2026-08-02

- Initial cross-agent usage, cost, capacity, history, and automation reports.
