---
summary: Qualify Spendwatch's optional managed PostgreSQL backend while keeping the local CLI on native SQLite.
read_when:
  - Moving the private Spendwatch server to disposable Cloudflare Containers.
  - Changing managed SQL transport, import, archive durability or transaction behavior.
---

# Managed database conversion

Managed read-only report readers can reuse a disposable binary cache under
`SPENDWATCH_SERVER_ROOT/.report-read-cache`. Only four explicit deterministic
archive queries qualify. Every access still checks the original projection's
database permissions and result types, then reads row-version metadata from
PostgreSQL in the same repeatable-read snapshot as a cold fetch. Inserts,
updates, deletes, table/database recreation, server recovery and transaction-ID
epochs invalidate saved results. A database failure never serves a stale file.

The private, checksummed files retain the complete result, including signed
64-bit values. Missing or corrupt files cause a fresh database read. They are
bounded to one current file per query/identity and are not application state,
recovery archives or a replacement for PostgreSQL. Native SQLite, writers,
parameterized reads and all other queries keep their existing behavior.
File loading and persistence run outside the database transaction so slow
container disks or CPU limits cannot consume its idle timeout. Readers already
inside a caller-owned transaction bypass the optional cache.

The managed reader sends fixed timeout, durability and read-only settings in
the PostgreSQL startup packet, then independently verifies durability. Capacity
renders batch all live account/window burn reads into one query. Stale readings
still age on every render and need no burn-history connection. Forecasts retain
case-insensitive account matching, provider/window separation and per-sample
maximum aggregation across devices.
The managed capacity renderer retains one read-only connection for at most five
minutes. It runs fresh queries on each render, discards a failed socket without
replaying the read, and reconnects on the next request. Native CLI reads retain
their existing connection lifecycle.

Production serves from this managed build on Cloudflare EU since the cutover
recorded in the manager repository's Spendwatch Cloudflare operations runbook;
the source SQLite writers on `ops-eu` are stopped. Publish a candidate only
through that runbook's reviewed release, staging first.

The gateway usage ledger adds three nullable INTEGER columns, `observed_calls`,
`ledger` and `routed_calls`, to `spend_month` and `spend_report`.
`addArchiveColumns` adds a missing one with `ALTER TABLE` the first time a
writer opens the archive, so the managed database migrates on its first write
after a release that brings them. That migration needs the owner's approval;
the application role must own both tables, and the `ALTER` briefly takes an
exclusive table lock bounded by the managed lock timeout. Two writers that
migrate at the same time are tolerated: the second re-reads the columns after
its `ALTER` fails, and the managed layer drops its cached column lists after
any DDL statement, failed or not. `test/managed-gateway-archive.test.ts` holds
the month take-over, a refused take-over, an archive from before the columns
and the concurrent migration to identical results on both engines.

The coordinator's Antigravity sign-in state adds one table, `antigravity_signin`,
with the primary key (`provider`, `device`, `profile`). Its columns are
`account`, `signed_in_as`, `state`, `checked_at` and `checked_ms`. The first
`POST /api/capacity/poll/signin` that a writer accepts creates it with
`CREATE TABLE IF NOT EXISTS`, the same way `capacity_poll` is created. No
`ALTER` is needed, and no existing row is touched, because the table has never
been deployed without the device column. Before the first state arrives, reads
find no table and report no states. A database that cannot create it reports the
failure, and the sign-in state is then not stored. The quota read itself is not
affected. Both engines are covered by `test/managed-antigravity-signin.test.ts`,
which runs under `scripts/managed-fixture.ts` on a machine with Docker and is
skipped elsewhere.

The long-running server holds its alert push store and its quota poll store
through `ReconnectingPushStore` and `ReconnectingPollStore`. The managed layer
closes a connection after a transport error and never reopens it, so each
holder discards its store and opens a fresh one on the next call; the failed
statement is never replayed. The push store reconnects only when
`isDeadConnectionError` is true (a `ManagedDatabaseError` with `transport`), so
ordinary failures do not reopen the connection every monitor tick. Native
SQLite never matches that check.

The capacity monitor on that server reports per failure episode, not per tick. Before, any
failure outside native SQLite's `database is locked` produced a `spendwatch.monitor.failure`
report and a stderr line on every poll, and the SQLite rule itself went permanently silent
after its fourth consecutive poll. Now the first failure of a
tick stage reports once, a contended failure — native `database is locked`/`is busy` or the
managed backend's `55P03` — waits for the fourth consecutive contended poll in that stage,
and an episode that is still failing emits one reminder per 30 minutes rather than nothing.
A tick that completes its own work ends the episode, so the next occurrence is reported again;
a process restart begins a fresh episode. Nothing is retried or replayed: the failed statement
is still never re-run on the dead connection, the next tick issues it again, and
`ReconnectingPushStore` still discards and reopens only on a transport death.

A contended failure is the exception to that reset, because another writer briefly releasing the
lock is not the end of the fault. The monitor polls every 15 seconds, so an episode boundary on
every lucky poll re-armed the escalation and one sustained `55P03` reported every eighth poll —
about 720 events a day, which is what filled GlitchTip SPENDWATCH-5 with 6,191 events. So a
contended stage and category can report at most once per 30 minutes across episode boundaries,
while a genuine defect keeps the contract above and reports at once when a good tick separated the
two occurrences. Contention is never silenced: once the window closes, a fault that is still
failing reports again even inside the same episode.

What a report and the log line may carry is bounded to a failure identity: the fixed stage
(`load-capacity`, `observe` or `pending-deliveries`), a category from a closed list, and an
exact five-character SQLSTATE or fixed errno name. Error messages, file paths, endpoints and
driver diagnostics are matched against fixed patterns and discarded, so the recurring
`ManagedDatabaseError` is now diagnosable from its code without any of its text being sent.

`observe` is where managed contention is expected, so it takes the writer lock only when it has
something to write. Each tick first compares every weekly window's account label, reset identity and
rounded remaining value with its `push_account_state` row, using a plain read and no advisory lock.
When all of them match, the tick returns with no transaction and no write. A threshold needs a
changed value to cross, so an unchanged poll can neither lose nor repeat an alert. Any change or
missing row makes `PushStore.observe` take the shared per-database advisory lock with
`pg_try_advisory_lock` before `BEGIN`, re-read each row inside that transaction, and apply the
threshold, delivery and state writes. Native SQLite keeps its blocking transaction on every tick.
When another managed writer holds the lock during a change, `observe` defers with no transaction,
no mutation and no replay, and throws a typed `ManagedDatabaseError('55P03')` that the next tick
simply tries again. The state row is unchanged by a deferral, so the next tick detects the same
crossing. `push_account_state.updated_at_ms` advances when an observation writes state.
An unchanged poll leaves it in place. A `55P03` at
`observe` carries category `managed-writer-deferred` when the shared writer try-lock
declines before `BEGIN`. PostgreSQL's own `55P03` from a statement lock failure
carries category `managed-lock-contention`. Both share the fourth-consecutive-poll
gate. Historical events that use the older category do not identify the lock.
A connection that was lost or never answered (the managed layer marks it both `transport` and
`transient`) uses the same fourth-poll gate and 30-minute bound: a single drop between Cloudflare
and the database heals on the next tick and only shows in the log, while an outage of about a
minute reports. Ten lost connections inside 30 minutes also report, even when good polls separate
them, so a flapping link is not silent. A `57014` that the server raised is a slow statement and still reports at once.
GlitchTip intake receives the stage and category together in the `operation`
tag and the SQLSTATE in `error_code`.

`/api/managed-watermark` reads the newest session-log sample of one device through
`idx_capacity_history_source_devices`. On a large managed archive, create a new index with
`CREATE INDEX CONCURRENTLY` before the release that declares it: the release's own
`CREATE INDEX IF NOT EXISTS` then finds it, instead of blocking writers while it builds. Before
releasing, confirm that `pg_index.indisvalid` is true for it: a failed concurrent build leaves an
invalid index under the same name, which `IF NOT EXISTS` accepts and queries ignore.

HTTP requests use the same classification (`src/http-failure.ts`). The capacity
page, `/api/managed-health` and `/api/managed-watermark` are idempotent reads, so
when their connection died they retry once on the fresh connection the holder
opens; a statement timeout or SQL error is never retried, and writes are never
replayed. A request that still meets a temporary state (`managed-transport`,
`managed-timeout`, `managed-lock-contention`, `managed-writer-deferred` or
`sqlite-busy`) answers 503 with `Retry-After: 5`. A lost socket or a timeout
reports `spendwatch.http.failure` once per route and category per outage, then
once per 30 minutes while it lasts; a successful request on the route ends the
outage. Writer-lock contention (`managed-lock-contention`,
`managed-writer-deferred` and `sqlite-busy`) is a brief burst that the client
already retries, so it reports only at the fourth consecutive contended failure
on that route with no success in between. Once it has reported, the same route
and category cannot report again for 30 minutes, even when successes separated
two bursts, and a contended outage that lasts longer than that sends a reminder.
This is the same rule the capacity monitor applies, and it replaced a report for
every short burst (SPENDWATCH-4: about four `55P03` events a day on
`capacity-poll`). Other failures answer 500 and report every time. Each report carries the route in
`operation` (`http.<route>` from a closed list), the `category`, the `status`
and the SQLSTATE in `code`. Before this, every failed request reported with only
its method, and the first read after a connection died always failed.

The ordinary CLI must retain native `bun:sqlite`, including its self-contained
build and local history archives. The managed server will select PostgreSQL
only for its exact configured application database path. Other local SQLite
files, including provider caches and independently restored archives, retain
their existing behavior.

A CLI command that writes to the managed archive (a `report --sqlite`, and the
other archive writers) may find PostgreSQL briefly unreachable. When the managed
layer can affirm that, it marks the error `transient` in addition to
`transport`: a bounded connect or query wait elapsed, a send or consume died on
an already authenticated connection, or `PQconnectPoll` failed and libpq's own
diagnostic — read once, bounded, matched on its host/location line only and then
discarded — reports a socket-level refusal or reset. The entrypoint treats those
as a retryable condition rather than a defect: instead of reporting
`spendwatch.cli.failure` and rethrowing a raw crash, it writes one line carrying
only the SQLSTATE the managed layer chose and exits 69 (`EX_UNAVAILABLE`) so the
next scheduled run retries. The `spendwatch.cli.archive-unavailable` event is
reported at `warning`, but only from the third consecutive transient failure, and
then at most once every 30 minutes while the outage lasts. Every CLI command is its own process launched
about once a minute, so the count has to survive between them: a command that
opened the archive and completed resets it (commands that never open it, such as
input validation, leave it alone), an isolated blip that recovers on its own never reports, and
a prolonged outage keeps reporting instead of going quiet. The count lives in
`.archive-outage.json` under `SPENDWATCH_SERVER_ROOT`; without that variable
there is nowhere to count, and every failure reports as before.

A managed writer lock held by another process (`55P03`) takes the same path: the
lock is refused before the command changes anything, so it prints the retry line
and exits 69. The rule is the capacity monitor's own (`classifyMonitorError`).
Every other failure reports `spendwatch.cli.failure` with a closed `category` and
the exact SQLSTATE or errno name as `code`, never the message.

That classification is affirmative and never the default, because
`PQconnectPoll` reports every connect-phase failure the same generic way. A wrong
credential, a missing password, a refused SSL policy, an unverified certificate
or an untranslated host is a configuration error, is not marked `transient`, and
still reports `spendwatch.cli.failure` and propagates unchanged. Ordinary SQL
errors carry no transport flag at all, native SQLite never produces these errors,
and neither one degrades this way. `transport` itself keeps its upstream meaning
for `isDeadConnectionError`, so a misconfigured connection still discards the
socket instead of being replayed. The driver's own diagnostic text names the host
and can quote the user, so it is never stored on the error, printed or reported.

The native libpq transport uses Bun FFI and PostgreSQL's verified TLS protocol.
Socket polling bounds connect and query waits. Parameters use libpq bindings,
with binary transport for blobs and explicit signed 64-bit result decoding.
It never automatically retries a statement after an uncertain transport
failure. A separate supervised controller must terminate the Bun process
after loss of database authority.

The current isolated transport fixture is loopback-only PostgreSQL on 15487.
Its random credential stays outside Git. Run its regressions with
`SPENDWATCH_TEST_PG_CONFIG=<owner-only-config> bun test test/managed-libpq.test.ts`.
Ordinary `bun test` skips that fixture. These tests cover binary/Unicode
fidelity, both signed integer limits, parameter binding, constraint rollback
and bounded connection failure.

`bun run test:managed-contention` (`scripts/managed-fixture.ts`) supplies that fixture instead of asking every
operator to keep one running. It starts a disposable PostgreSQL 18 container on `127.0.0.1:15487` through the
machine's own Docker daemon, with a tmpfs data directory and a password generated for that run, waits on a
bounded readiness probe that completes a real libpq query, writes the owner-only (`0600`) config to a private
directory under `/tmp`, then runs `test/managed-libpq.test.ts`, `test/managed-push-contention.test.ts`,
`test/managed-antigravity-signin.test.ts` and `test/managed-capacity-poll-contention.test.ts`
with `SPENDWATCH_TEST_PG_CONFIG` set. It removes only the container and scratch directory it named, on success, on
failure and on interrupt. If Docker is unreachable, the image cannot be fetched, or another server already owns
15487, the run exits `2` saying the fixture was unavailable: it never falls back to a
skip, and never borrows a database it did not start. It strips `SPENDWATCH_MANAGED_DATABASE_CONFIG`,
`SPENDWATCH_ARCHIVE_COMMIT_URL` and `SPENDWATCH_ARCHIVE_COMMIT_TOKEN` from the test environment, so a session
that happens to point at the serving archive cannot leak into the proof. The password is generated for the run and
passed to Docker through the child's environment, never the argument vector, and `SIGINT`/`SIGTERM` terminate the
command in flight and still take the fixture down. The only network use is an ordinary `docker pull` of the tagged
image (`postgres:18-alpine`) when it is not already cached.

The libSQL alternative was investigated using its maintained native Bun
driver. It preserved blobs, integers and rollback but rejected the attached
database and maintenance operations used by the existing archive path.
Its remote interface also rejected changing the reported synchronization and
lock-wait settings. It has not been admitted as this application's destination.

The compatibility layer is limited to Spendwatch's admitted SQL. It keeps
ASCII-only NOCASE comparisons, returned column aliases, positional bindings,
conflict handling and scalar MIN/MAX NULL behavior. A session writer lock is
acquired before opening a repeatable-read transaction, so waiting writers do
not inherit an older snapshot. Nested transactions use savepoints. Runtime
connections verify PostgreSQL fsync, full-page writes and synchronous commit.

Managed archives retain the existing readable SQLite archive format. A
repeatable-read export writes bounded batches into a local scratch archive,
then records typed row fingerprints. Compression is independently restored
and checked. Before pruning, the configured loopback supervisor must confirm
a complete, independently read-back off-machine copy. The live values are
fingerprinted again inside the deleting transaction; any changed value or
new old-history row rolls deletion back. Missing archive transport fails
before pruning. PostgreSQL maintenance reuses freed pages and reports actual
database size; it does not promise SQLite's file-rewrite behavior.

The supervisor archive protocol is an authenticated PUT of the gzip bytes to
`SPENDWATCH_ARCHIVE_COMMIT_URL`, restricted to HTTP loopback. Its separate
capability is `SPENDWATCH_ARCHIVE_COMMIT_TOKEN`. The response must contain
`durable: true`, the exact byte count and SHA-256 after independent storage
readback. This protocol is tested with an isolated local supervisor;
production R2 implementation and provider verification remain admission gates.

Existing uncommitted shared-polling changes were copied into the isolated
candidate without editing the primary checkout. The source admission lists
which files match the current serving code. The baseline native suite passed
before backend changes; managed tests compare real business outputs against
native SQLite using separate loopback PostgreSQL databases.

Managed normalized report snapshots use a SHA-256 idempotency key. An explicit
key or `SPENDWATCH_SNAPSHOT_ID` takes precedence; otherwise the writer derives
one from the reports and run metadata. The writer reserves a `runs` row with
`complete=0`, then commits each bounded leaf-table insert batch with its chunk
marker. The shared writer lock is released after every batch, so other archive
writers wait for at most one batch. A re-push with the same key resumes missing batches
without inserting duplicate rows, and the final receipt and `complete=1` update
are committed together. Snapshot readers must filter `runs.complete=1` so an
interrupted import is not treated as a finished run. The ordinary local SQLite
writer retains its single-transaction append behavior. `test/managed-report-import-contention.test.ts`
runs a large normalized report import beside real capacity polls and interrupts
one import between batches before checking that a re-push completes it without
duplicates.

The source installation selected for legacy reports is ordered by its stable
original archive label, rather than SQLite's private rowid. All valid source
installation groups have one original unsuffixed label; migration admission
checks that invariant. Native and managed tests cover resets and partial rereads.
The daily/monthly token summary and quota burn paths use the same database
factory as the server. Staging explicitly disables observation and every Web
Push send path, while preserving notification configuration in its isolated copy.

Monthly spend archive writes (`writeMonthlySpend`, body in `src/archive-writes.ts`) keep one
transaction for the whole run, so months that routed sources share still move together. Before
writing, the run reads what the archive holds in a few bulk queries (installations, month and report
rows, projects, day rows and capture times). The statement count therefore does not grow with the
number of reports. A (month, archive source) is skipped only when every stored value this run would
write is already equal: the report JSON text, the counting columns, the month row, the project rows,
the day rows and the capture time. Before its skip, a month is written once more while its stored
update time is before its close plus 26 hours, this run is later than that stored time, and this run
is no earlier than its close minus 26 hours. The 26 hours cover the widest spread of Mac time zones
(UTC-12 to UTC+14), so a re-import from any zone still moves the update time, and
`src/archive-ledger.ts` keeps finding the month complete. After that window an identical re-import
writes nothing. If the clock moves backwards, the later stored time is kept. Differing day rows are
written in batches of 200 with the same `ON CONFLICT` rule, and identical day rows keep their row
versions, which the website's read cache keys on. A skipped row keeps its old `updated_at`, so the
month card says "Last changed". Model and source names are made well-formed (a lone surrogate becomes
U+FFFD) before keys and writes, so names that become equal fold into one day row: the greater token
count is kept, and the measurement time is this run's when that count is at least the stored one. The
stored report JSON keeps the raw names. The run loads report JSON and projects only for entries that
can still be unchanged, by exact (month, source) pair. A report whose time zone is invalid fails the
import only when its day rows would be written. The transaction opens with `immediate()`, so the SQLite
write lock is taken before the bulk reads; the managed layer runs the same wrapper unchanged.
`test/managed-archive-writes.test.ts` counts the statements sent over the libpq connection and compares
row versions with `xmin`. `test/archive-differential.test.ts` checks random import sequences against the
row-by-row writer kept in `test/archive-reference-writer.ts`.

The representative import found a legacy NUL byte in `samples.detail`.
That logical text field uses PostgreSQL BYTEA with a type tag: zero for UTF-8
text and one for historical binary values. Text is decoded with strict UTF-8;
NUL and original blob/text distinctions survive exactly. Result-origin
metadata handles aliased reads. The importer fingerprints decoded logical
values against SQLite and normalized snapshot writes apply the same codec.

The isolated offsite qualification is `deploy/qualify-managed-archive.ts`.
It admits only the loopback test cluster on port 15487 and a loopback supervisor.
The private manager supervisor stores the native archive in staging R2, reads
it back independently, and only then confirms durability. Qualification proved
pruning two window rows and one account row, restoring from actual downloaded
R2 bytes, and a second restore writing zero rows. It does not mutate a serving
database or contact a quota provider.

History imports send at most 250 window rows per parameterized insert, and they
commit in chunks of about 2,000 window rows instead of one transaction per source
file. A managed writer holds the shared writer lock for its whole transaction, and
another archive writer waits up to the 10-second lock timeout for that lock. One
file-long transaction therefore made other writers (then including quota polls)
fail with `55P03` (the `managed-lock-contention` category), because a large uploaded
history file can hold the lock for longer than that timeout. Each chunk now commits
and releases the lock before the next chunk starts, so a writer waits for at most one chunk.
The existing sample keys, retention floor and first-sample-wins duplicate policy
remain unchanged. A failure keeps the chunks that already committed. The collector
touches a file's marker only after its import succeeds, so the next run reads the
file again. Repeated samples are ignored, so the retry reaches the same history.
A file that fits in one chunk still commits or rolls back as a unit.
`test/managed-capacity-poll-contention.test.ts` runs a real history import beside
polls and a second archive writer with a 500 ms lock budget, and it fails if either
is rejected.

The quota coordinator's own tables, `capacity_poll` and `antigravity_signin`, have
a lock of their own since 20 December 2026. No archive writer touches them, yet
they shared the archive's writer lock, so each upload that held it refused quota
polls until that upload was split into chunks. `report --sqlite` still writes all
months of an upload in one transaction, which can take minutes. Coordinator writes
now go through `coordinatorTransaction` (`src/database.ts`) and only wait for each
other. The two locks do not exclude each other, so such a transaction must not
touch an archive table; a nested archive transaction inside it is refused. The
capacity history row that follows an accepted reading is an archive write, but it
never waits: the managed driver would block the whole server, and several readings
in a row would outlast the client's ten seconds. A reading that meets a busy writer
stays in memory (at most 500) and is written with the next accepted readings once the
lock is free, 20 at a time. A restart or a lost connection in between loses the
readings still waiting.

When normalized source-health records identify current devices, the dashboard
shows sign-in requirements only for those devices. Historical account and
window data remain intact. Standalone inputs without valid source-health
records retain their existing authentication prompts.
