---
summary: "Quota readings preserve one provider pool, real timestamps, and coordinator-owned polling state."
read_when:
  - Changing Codex or Claude capacity collection.
  - Changing Gemini capacity collection or the Gemini quota card.
  - Changing quota freshness for Capacity views or decisions.
  - Changing the Antigravity sign-in, the T3 profile account pins, or `spendwatch antigravity-login`.
  - Changing how a swapped or signed-out Antigravity profile reaches the hosted Capacity page (the poll coordinator's sign-in route).
  - Investigating a mismatch between Spendwatch and a provider quota page.
  - Changing capacity poll coordination or snapshot persistence.
  - Changing the Local Qwen capacity card.
---

# Quota accuracy

Spendwatch reports an official provider quota value for one account and one
quota pool. It does not add per-machine usage to a provider percentage.

Codex app-server can return generic (`codex`), legacy, and model-specific
(`codex_*`) pools in one response. The collector selects exactly one coherent
pool: generic first, then legacy, then the alphabetically first viable
model-specific pool. It never combines matching-duration windows from separate
pools. The selected pool identifier is retained with the sanitized snapshot for
diagnosis.

The collector sends `account/read` with `refreshToken` first and reads the rate
limits only after it answers. app-server runs requests concurrently, so sending
both together read the quota with an expired token and returned 401.

Live capacity is discovered from a profile's credential, not from its history.
`codexCapacityProfileHomes` lists `$HOME/.codex` and `$HOME/.codex-*` directories
that hold their own regular `auth.json`, default home first, resolved to real
directories so a home reached through an alias is read once. A signed-in profile
with no `sessions` or `archived_sessions` directory is therefore still collected,
and the reader never creates a history directory or moves a credential to get it.
A profile whose `auth.json` is a link to another home's login is not counted as a
second account. The rollout-root scan remains as a union so Qwen worker homes and
archived-only homes keep their accounts; as before, that legacy scan resolves
symlinked roots, so a borrowed credential can still surface there under its own
account. Discovery only proposes homes: the native `account/read` decides whether
a home is a ChatGPT subscription account, and an API-key mode, a free plan, or a
missing quota window contributes no capacity rather than an estimate.

A Codex card is named by its profile, like a Claude card: `~/.codex-secondary` is
"Codex Secondary", and `primary`, `secondary` and `tertiary` keep that order. The
collector reads the name from the home's directory, only from a plain `.codex-<name>`
suffix, and attaches it to the result after the coordinator step, so a shared snapshot
from a server that predates profiles still carries it. When the default `~/.codex` and a
named home hold the same login, the named home gives the label. An account with no
profile keeps the positional label, which orders by email, so a new login could take
another account's "Secondary" until it is added under a named profile.

The shared coordinator owns quota attempt timing: Codex may read once a minute,
Claude once every two minutes, and a rate limit has at least a one-hour
cooldown. When the coordinator is unavailable, a source can display only its
validated locally cached shared result; it does not issue a provider fallback
read or alter the remote lease or cooldown.

A shared snapshot can freeze while the coordinator is reachable: if the machine
that wins each lease keeps failing (for example a revoked login on one Mac), the
coordinator backs off and every other machine keeps receiving the old reading.
When a machine gets no lease and the newest snapshot it knows, shared or local, is
more than 4 minutes old, it reads the account directly, at most once per
4 minutes per account and at most once per hour after a rate limit. Four minutes
plus one two-minute collector cycle stays inside the 7-minute window after which
a five-hour or weekly card reads "Not current". The machine caches the result and
publishes it to the coordinator (`/api/capacity/poll/publish`), because the
dashboard renders the shared snapshot. Publishing replaces the shared snapshot only
with a newer reading and leaves the lease, failure count and cooldown untouched,
and an older shared snapshot never replaces a newer local reading.
The server also records every reading it accepts through `complete` or `publish` in
the capacity history (devices `["coordinator"]`), so the history page keeps the
same readings the card showed, including accounts that no uploading Mac can name.
A reading that also arrives in an uploaded limits file has the same sample key and
is stored once. A history write failure is logged and never fails the poll. A Codex email signed in to
several homes is read from the first home that answers, so one stale login does
not hide a working one; a rate limit stops that fallback because it applies to
the account.

The server holds the poll store through `ReconnectingPollStore`. A managed
PostgreSQL connection closes itself after a transport error and never reopens, so
the store is discarded after any non-validation failure and the next request opens
a fresh connection; the failed statement is never replayed. Database failures
return HTTP 500, and only a malformed request returns HTTP 400. If every claim
returns 400 and collectors show only cached data, the server predates this
behavior: restart the container, then publish a release that includes it.

Snapshots more than five minutes ahead of local time are rejected. Smaller
clock skew can be stored so a source is not needlessly discarded, but it stays
stale until local time reaches its sample timestamp.

A provider percentage stays live through 5% of its quota window, with a minimum
of five minutes and a maximum of seven. A reading with no positive finite
numeric window length gets five minutes. The seven-minute cap covers the healthy
one-minute collector cadence, two-minute Claude polling and bounded import delivery, and
matches the recommendation freshness budget. A reset at or before the current
time marks the reading expired regardless of sample age.

The capacity page may immediately render a newer authenticated coordinator
snapshot already stored in `capacity_poll`, before its imported limits file
arrives. It overlays only a registered matching Codex or Claude account and
never writes, contacts a provider, or creates an account from the cache.

Historical `capacity-history-export` records percentage windows and timestamps
from Codex session logs, but a default `~/.codex/auth.json` identifies only the
account signed in now. Exports therefore use `Unknown Codex account` for the
default profile. Named profiles are labelled as unverified profiles unless an
operator explicitly supplies an account for that export root. The exporter
never relabels historical quota percentages from a current credential.

Credit blocks are reported next to the quota windows, not inside them, and they
use different units. Claude's promotional cloud credits arrive as dollar
amounts, while its paid extra usage arrives as integer cents; the collector
converts the cents so both reach the dashboard in one currency unit. A
malformed Claude credit block with invalid amounts — such as a non-finite amount
or a remaining balance above its limit — is dropped while its snapshot's quota
windows are kept. An unparsable promotional expiry is omitted, so the valid
balance remains visible. A malformed Claude credit reading is a reporting gap,
not a reason to discard an accurate window. Codex purchased-credit fields remain
part of strict snapshot validation. A null Codex balance is an absent credit
reading, so it does not discard valid quota windows. Unlimited credits with no
balance use the existing zero-balance representation.

An exhausted Claude allowance is not an absent one. When extra usage runs out, the
usage endpoint stops returning the credit blocks: the cloud-credit block is null and
`extra_usage` becomes disabled with `spend_limit_reached: true` and no amounts. The
collector marks that reading `creditsExhausted`, and only when no live credit figure
is present, so a disabled block that never reached its limit stays unmarked. The
capacity poll store holds one row per account and overwrites it on every poll, so it
also carries the last credit figures forward as `lastKnownCredits`, with the time they
were last read from the provider. A reading that still omits them keeps the original
time; live figures replace and clear it. The carry runs in `complete`, in the local
`cacheSnapshot`, and in the collector, so a shared server that predates the field
cannot erase what this Mac already holds. The kept block is re-validated on every
write and read, and a future-dated one is dropped. The card shows the kept figures as
"exhausted" with their last-seen date, only while the provider reports the allowance
spent, and says "Credits exhausted" without an amount when no figure was ever
recorded. History tables do not store credit figures, so the first reading that omits
a block can only keep what the store was already holding.

When the default Claude home can read an account but its matching named home
has a locked Keychain, the collector uses the named home's public account email
to retain the card label. A named home alone supplies no quota reading.

Named Claude profiles can keep their login in macOS Keychain rather than in
`.credentials.json`. Discovery uses only the profile's exact service,
`Claude Code-credentials-` followed by the first eight SHA-256 hex characters
of its absolute configuration directory. It never borrows the default profile's
credential. A live file credential still takes precedence. An expired file can
fall back to a newer login in that profile's exact Keychain service; an absent
or older Keychain login leaves the file available for renewal. Keychain
refreshes retain the exact original service, account and Keychain path.

## Gemini card

Gemini publishes neither a 5-hour window nor a weekly one. `capacity-current
--provider gemini` reads the same `retrieveUserQuota` call the official Gemini
CLI makes, so it gets one bucket per model id: a fraction left, sometimes an
absolute amount, and the instant that allowance refills. The shared coordinator
reserves one attempt per account every five minutes, and collection is opt-in by
presence — a machine with no signed-in
`.gemini/oauth_creds.json` produces no card and sends no request, and a
credential file that is a link, owned by somebody else, or readable by the
group is refused with a fixed reason rather than a read.
The judgement and the read share one descriptor — opened `O_NOFOLLOW`, judged by
its `fstat`, read from that same fd — so the file cannot be swapped for another
account's grant in between, and `O_NONBLOCK` stops a planted pipe from hanging the
collect. Only the grant file is held to 0600: the CLI writes the account label with
no mode at all (chunk-37D3S3FZ.js:284911) and it holds no secret, so demanding a
private label would lose the account and the card with it.

Because the API reports a reset instant and never a cycle length, the row's
`windowMinutes` is a nominal 24 hours used only by the pace and burn maths;
`resetsAt` is the figure to act on. A reset already behind us is carried rather
than dropped, which is what lets the card say "Cycle ended" instead of showing a
percentage from a cycle that no longer exists, and what makes the burn forecast
decline to say anything rather than project a window through a closed cycle.

Only the aliases the CLI itself folds are merged: `gemini-3-flash`, `-3.5-flash`
and `-3.8-flash` share one Flash allowance and the two flash-lite ids share one of
theirs (chunk-37D3S3FZ.js:406024-406032), so they collapse to one row and the
tightest bucket wins it. Every other reported id keeps its own row, because two Pro
versions are two allowances and merging them would report one averaged figure for a
quota that is really two. Where a family does hold several rows, the card and the
text output name each row by the ids it reports rather than by the family heading
they all share. A bucket that reported no fraction at all is dropped rather than
read as a spent one: `Number(null)` is 0, and a coerced zero is not a measurement.
The headline is the most constrained Pro bucket — the allowance an agent
hits first — falling back to the tightest row at all, and the top three rows
also fill the shared `primary`/`secondary`/`tertiary` windows, so a consumer that
already reads Codex or Claude capacity reads Gemini the same way.

One collect spends at most one OAuth refresh grant per account. Google can
rotate a refresh grant when it issues a new access token, and this collector may
never write the rotated grant back: the gateway owns that file and its lock, so
a second exchange in the same read could strand the stored login. Both Code
Assist calls therefore share the one token the session obtained. A refused
`invalid_grant` is reported as a sign-in problem, the same class as a 401, and
never as a retry.

The refresh uses the official CLI's own installed-app OAuth client. Spendwatch
keeps no copy of it in source: `src/gemini-oauth-client.ts` reads the pair from
the installed `@google/gemini-cli` bundle (the `gemini` on PATH, then the npm,
Homebrew and `~/.local/bin` locations a launchd PATH lacks). Without an installed
CLI an expired token cannot be refreshed, and the read reports `unavailable`
without contacting Google; a still-valid access token keeps working.

### Antigravity sign-in

Google moved Google AI Pro and Ultra subscriptions from the Gemini CLI to
Antigravity CLI (`agy`) on 18 June 2026, and GateFox's `gemini-subscription`
provider now signs in through it. Its sign-in is
`<gemini home>/.gemini/antigravity-cli/antigravity-oauth-token`
(`{token:{access_token, refresh_token, expiry}, id_token_email}`); with GateFox's
default home that is `<state>/gemini-home`. A home holding it is read before the
older `oauth_creds.json`, under the same descriptor checks, and the account is
named by `id_token_email`. Spendwatch runs the official Antigravity CLI's
`agy usage --json` command to get the subscription's actual buckets. The
older model-discovery endpoint can return full allowance for both pools even
while the subscription has already spent quota.

The collector discovers the two named T3 provider profiles in place, under
`~/.t3/userdata/providers/antigravity/<SHA-256 of instance ID>/antigravity-acp`.
T3 supplies the **Gemini Primary** and **Gemini Secondary** profile names.
The Capacity page keeps Gemini Primary with the main provider cards and places
Gemini Secondary on the final row after Claude Tertiary and Codex Tertiary.
Claude, Codex and Gemini cards with two quota windows show them side by side;
with three or more, the card also spans two grid columns, so the board fits a
14-inch or 16-inch laptop screen without scrolling.
When a GateFox home holds the same login, its sign-in supplies the read and
the T3 profile still supplies the name. On each collector, Spendwatch prefers
the active T3-managed executable and otherwise looks for the standalone
Antigravity CLI. The executable needs to support `usage` (1.5.22 or later).
It runs once per coordinated account read with an owner-only copy of the
sign-in in a disposable home. The original grant and settings are untouched.

Antigravity can publish five-hour and weekly buckets for both **Gemini
models** and **Claude & GPT models**. The Capacity card displays each bucket
that the CLI reports. Starter accounts can report only a weekly Gemini bucket.
The CLI does not return a billing tier name. After the usage command finishes,
the collector uses its already-refreshed, isolated access token for
`loadCodeAssist` with Antigravity metadata, preferring the reported paid tier
name over the current tier. This request is best effort and never replaces
the quota buckets. If no explicit tier is available,
the card labels the observed entitlement (Dual pool, Weekly only, or Gemini)
rather than claiming a specific Google AI subscription. Existing named tiers
remain intact. Each official pool/window receives its own 90% utilization
target in the planner. The card renders the same moving pace marker and
run-out forecast as Codex and Claude on each active quota bar, rather than
separate utilization disclosure rows. Untouched windows show available capacity
without inventing a reset time. Stale and legacy nominal windows do not get
live pace recommendations. Qwen is not included in this planner.
An epoch reset marks a window with no running timer. The router's primary
window is the most constrained Gemini bucket. An unavailable command or a
missing quota response leaves the last valid reading to age normally.

The historic five-hour window ledger is kept independently of the official
weekly bucket. Legacy snapshots remain readable, including their historical
weekly-cap indication. Future weekly readings use the reported fraction and
reset time directly.

### Shared keychain and account pins

`agy` 1.5.25 keeps one login-keychain item (service `gemini`, account
`antigravity`) that every T3 Antigravity profile shares. It reads that item
before the profile's own `antigravity-oauth-token` file, even with
`AGY_ACP_FORCE_FILE_STORAGE=1`. A refresh in one profile can therefore write
another account's token into the other profile's file. On 8 December 2026 the
Secondary profile (`edi@joinfella.com`) was rewritten to `edihasaj@gmail.com`.

T3's `SSH_CONNECTION` workaround used to keep agy off that keychain item. It no
longer prevents the read. So a profile can be swapped again at its next T3 start,
even right after `antigravity-login` has written a correct sign-in to its file.
The profile file then names the pinned account while T3's running sessions
authenticate as another one. The runtime check below is how that shows up.

Spendwatch keeps each profile's expected account in
`~/.local/state/spendwatch/antigravity-profiles.json` (0600, in a 0700
directory; `SPENDWATCH_ANTIGRAVITY_PINS` overrides the path). The file holds
addresses only, never a token.

| Observed sign-in of a profile | Result |
| --- | --- |
| Its own pinned address | Read as usual |
| No pin yet, and no other profile holds the address | Pinned to that address, then read |
| No pin yet, but the other profile is pinned to it | Swap: held back, no pin written |
| A different address from its pin | Swap: held back, the pin is kept |
| The address pinned to the other profile | Swap: held back, so it never merges into that account |
| Its file shows the pin, but its newest recent `acp-server` log names another address | Runtime swap: the file is read as usual, and the swap is reported |

The runtime check reads one line from the profile's own agy log. It takes the
newest `<profile home>/log/acp-server-*.log` modified within the last six hours,
reads only the last 256 KiB of that file, and uses the last
`OAuth: authenticated successfully as <address>` line in it. It refuses symbolic
links and names nothing else from the log. An older log, a log with no such line,
or no log at all is no signal. Its swap is `via: "runtime"`: the profile's home is
still scanned, because its file is correct, and the card and banner say
`T3 is running as <observed> — sign in again`.

A swapped profile's home is not scanned, so its account never merges into the
other account's card. The other profile keeps its own card. The swap reaches
these places:

* `capacity-current --provider gemini` prints only quota rows, as it always
  has. The swap goes to stderr as `gemini capacity account-changed …`.
* `spendwatch antigravity-status [--json]` lists every profile with a sign-in
  problem, as `authentication-required` records. A swapped profile carries its
  expected `account` and `signedInAs` (the address it is actually signed in
  as). A profile pinned to an account with no readable sign-in carries only the
  `account`. Records have no `device`, because the collector stamps it. The
  command reads local sign-in files, pins and the runtime log only, and never
  contacts Google. Pins follow the same first-sighting rule as the quota read, so
  the two cannot disagree. It exits 0 whenever the profiles could be judged. A
  pin that could not be written is named on stderr and does not change the exit
  code. It exits 1 only when the pin file cannot be read, because then nothing
  can be judged.
* Collectors publish those records. Whenever Gemini is read, `refresh-capacity.py`
  on each Mac runs `antigravity-status --json` whenever a Gemini sign-in exists or
  a profile is pinned, and adds each record to its limits payload with `device`
  and `devices` set to its label. Notices ride along with quota rows only: a
  cycle with no quota row is never marked fresh by notices alone. `export.sh limits`
  does the same. A binary whose `--help` does not name the command is never asked,
  and a failed run adds nothing and never fails the cycle. Notices are kept apart
  from quota rows: a record keyed by profile and account never merges into that
  account's quota row. A notice never makes a quota batch invalid; a bad quota
  row still rejects its own provider's batch, as before.
  A notice clears in two ways: a fresh quota row for its exact account, or a
  successful status read on that same Mac that no longer reports its exact
  (profile, account) pair. A notice from another Mac is never retired by this
  Mac's read.
* The dashboard reads `signedInAs` from the record, and the expected account's
  Gemini card says `T3 is running as <address> — sign in again` in place of `Not
  current`. Its numbers are left as read, and the card text is the only change.
  A card that is still inside its freshness window keeps its numbers until that
  window passes. The Authentication required banner names the command that fixes
  it: `spendwatch antigravity-login --profile <name>`.
* The hosted page also gets the coordinator path described below, which needs no
  collector. A notice from a collector and a coordinator state for the same
  device, profile and account are one notice: the coordinator state wins.

The first sighting is trusted. If a profile was already swapped before any pin
existed, the pin can record the wrong account; `--expect` in the login command
below corrects it. A pin file that is unreadable or names one account twice is
never judged or written: the collector says so and reads as it did before.

### Coordinator sign-in state (hosted Capacity page)

A Mac that runs only `refresh-capacity.py --only-local` for Local Qwen sends no
collector notices, so a swapped profile there never reached the hosted page.
Studio is that Mac: it holds both T3 profiles and runs the coordinated Gemini
poll, which already reads them every two minutes. The poll now reports their
state too, so no collector upload is needed.

```
capacity-current --provider gemini            (every 2 min, Studio)
  └─ review: judge each profile against its pin   (no network)
       └─ POST /api/capacity/poll/signin, one per pinned profile
            body: {provider, profile, account, signedInAs?, state, checkedAt}
                  state = healthy | swapped | signed-out
                                │
                                ▼
hosted server: validate → one row per profile in table antigravity_signin
                                │
Capacity page render ───────────┘
  fresh rows (≤ 10 min old) → CapacityAuthenticationRequirement (with device)
  merged over the collector's notices for the same device, profile and account
       swapped   → card: "T3 is running as <observed> — sign in again" + banner
       signed-out→ card: "Signed out — sign in again" + banner
       healthy   → no banner (a correct sign-in clears it)
```

Each state holds the provider, the device, the profile, the pinned account, the
observed account (only when swapped), the state and a timestamp. The device is
the Mac's label: `SPENDWATCH_SOURCE_LABEL`, else the `SPENDWATCH_SOURCE_LABEL`
line of `~/.config/spendwatch/source.env`, else the lowercase short hostname. A
label that is not valid names no device, and that Mac reports no state. Nothing
else is sent: no token, path or provider response. The coordinator refuses, with
400 and no stored change, any other field, an unknown profile, a device label
that is not `a-z`, `0-9` and hyphens (starting with a letter or digit, at most 63
characters), a malformed address, a state that does not match its fields (a swap
must name a different address; a healthy or signed-out state names none), or a
timestamp more than five minutes ahead. The rows are keyed on (provider, device,
profile). A newer state replaces its row, and an older one is ignored.

A state is shown for ten minutes. The poll sends every two minutes, so a
Mac that stops reporting loses its banner within ten minutes instead of keeping
a stale one. A pinned profile with no readable sign-in is `signed-out`; an
unpinned profile is not reported, because the first sighting pins it first.
A swapped profile with no pin (only possible for a profile never pinned) names no
account, so it has no card to attach to and is not reported.

This path does not replace the collector notices. A full-collector host such as
macbook-server keeps publishing them, and a notice clears on its own rules. The
coordinator's own clearing is the `healthy` state, which removes a collector
notice for the same device, profile and pinned account. Another Mac's notice for
the same profile is left alone.

`antigravity_signin` is created on first use by the first writer that opens the
coordinator database, as `capacity_poll` is. It has never been deployed without
the device column, so nothing needs migrating. See `managed-database.md`.

### Signing a profile in again

```
spendwatch antigravity-login --profile secondary [--expect edi@joinfella.com] [--no-open] [--timeout 300]
```

1. The expected account is `--expect`, or the profile's pin. With neither, the
   command stops and asks for `--expect`.
2. It refuses a profile whose T3 home does not exist, a sign-in file that is a
   symbolic link or belongs to another user, and an account pinned to the other
   profile. Nothing has been changed when it refuses.
3. It runs the official `agy acp` in a disposable home with a stub keychain
   (`antigravity-keychain.ts`), so the shared keychain is neither read nor
   written. agy runs against a disposable gemini directory, not the profile's
   own, so agy cannot rewrite the profile file while the sign-in is in
   progress.
4. It prints the sign-in URL and opens it with `/usr/bin/open` unless
   `--no-open` is given. Sign in as the expected account.
5. If the browser cannot reach agy's `http://localhost` listener, paste the
   whole callback URL into the terminal. The line is delivered only when it is a
   loopback `http` URL on the port and path agy named, carries that sign-in's
   `state`, and carries a nonblank `code` or `error`. Any other line is ignored and
   never echoed.
6. It reads the new token back from the disposable home, checks that its account
   is the expected one, and writes it to the profile's file through a 0600
   temporary file and a rename. It then pins the account and prints the account
   and tier. The token is never printed.
7. It kills the agy child and deletes the disposable home, whatever happened.
   Ctrl-C, SIGTERM and SIGHUP cancel the sign-in the same way, with exit 130,
   and leave the profile unchanged. An early failure from agy ends the command at
   once; it does not wait out `--timeout`.

A wrong account exits 1 with `agy signed in as <address>, not <expected>; …
was not changed`, and the profile file and pin stay as they were.

If the profile file is written but the pin is not, the command exits 1 with
`… sign-in WAS updated to <address>, but the pin was NOT written`. Run the command
again to pin it. The profile keeps the new sign-in in the meantime.

After a successful sign-in, a recent session that T3 started earlier can still
run as another account. The command then prints a `Note:` line. It does not
restart anything, and the shared keychain is untouched. The runtime check keeps
reporting the profile until those sessions end, and until the next T3 start reads
a keychain that names the pinned account. Fixing the keychain is outside this
command.

## Local Qwen card

Local Qwen publishes no quota window, so `capacity-current --provider local`
(or `qwen`) builds its card from the machine itself, with
no provider pacing and no coordinator lease:

- **Local Qwen**: tokens this machine sent to the self-hosted model, whichever
  agent routed them. It carries no money. If the usage report cannot be read,
  the card omits the figures instead of showing zero.
- **Farm line**: how busy the shared farm is right now, e.g. `Farm: 3/8 busy ·
  1 waiting · 33 tok/s · up to 6`. The collector reads
  `GET <SPENDWATCH_FARM_CAPACITY_URL>` once per run with a `Bearer` token from
  `~/.local/state/dgx-qwen/token`, waiting at most 5 seconds in total; the token
  is never logged, printed or stored. `running_requests`,
  `waiting_requests` and the speed keys are omitted (never zero) when the
  router has not measured them. `max_concurrent_requests` is the farm total
  across both Sparks, so when several machines' snapshots merge the card keeps
  the newest reading and never sums. The collector runs every 5 minutes, so a
  reading older than 12 minutes (two missed runs) renders `not current`. Only
  the router's `stream_tokens_per_second` is shown, as a per-stream speed
  labelled just `tok/s`. The card may append the routed scheduler's worker
  limit as `up to N` (slots routed may fill with workers), read best-effort
  from `sources.qwen.reserve_slots` in `routed status --json`. Any farm
  failure — no token file, network error, non-200, bad JSON, missing routed —
  only omits the farm line; the rest of the card is unaffected.

  **Setting.** The URL is never built into the code. Each collector machine
  names it with `SPENDWATCH_FARM_CAPACITY_URL`, read from the environment first,
  then from the `SPENDWATCH_FARM_CAPACITY_URL=` line of
  `~/.config/spendwatch/source.env` (the same file as `SPENDWATCH_SOURCE_LABEL`).
  Without it the farm line is skipped, and the run writes one stderr line,
  `qwen capacity farm skipped: … is not set`; the rest of the card is unchanged.

  **Which addresses get the token.** The token is sent only when:

  - the URL is `https` (TLS checks the certificate against the host name), or
  - the URL is `http` and every address the name resolves to is loopback
    (`127.0.0.0/8`, `::1`) or Tailscale (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`).

  The name is resolved once. For plain http every answer must pass the check.
  The request then goes to a checked address with the URL's own `Host` header, so
  a later DNS answer cannot move it. For https the certificate check, against the
  name in the URL, is what protects the token. A refused address sends no request.
  A redirect is not followed: it is refused after the one request that received
  it. A refusal writes one stderr line, `qwen capacity farm refused: …`, which
  never holds the token or the address.

The card reads its own machine, so it is only as current as the last time a
scheduler ran the command on that machine. A failure goes to stderr and stdout
stays the JSON contract.

A report build scans the whole window whichever agent is asked for, so the
30-day window is far costlier than the 1-day window (about 40 s against about
4 s on a busy machine). The 30-day
totals are cached in `~/.local/state/spendwatch/local-capacity.json` for 30
minutes, so a frequent schedule normally pays only for the 1-day window. A
cached sample from the future or with malformed fields is ignored, and the
1-day figures are always read fresh. A scheduler must allow a cold read (no
cache) to finish, or the cache never fills.

A report build reads compressed Codex archives through the persistent decoded
cache described in `docs/codex-compressed-rollouts.md`. A warm 30-day refresh
reads the cached files and writes no transcript data. The first refresh on a
Mac fills the cache at a capped rate. It may take more than one scheduled run
to finish, and every completed entry is kept between runs.

The Local Qwen report build tolerates a divergent Codex rollout (for example an
archive copy whose `model_provider` header was rewritten) by reading its longest
complete copy. Qwen figures cannot depend on which copy of a non-Qwen rollout
wins, and one divergent file must not blank the card. Ordinary `report` builds
still refuse divergent copies. The scheduled local refresh allows a 170 s cold
read, because a month scan without cached totals can take about 100 s.

`gatefox` is the renamed local subscription gateway. Codex rewrites an archived
rollout's header to the current provider name, so the live copy says
`subscription_gateway` and its archive says `gatefox`. The Codex parser treats
both as one provider, so the two copies of a session agree and the strict
duplicate proof accepts them instead of failing the whole report.
