---
summary: "Compressed Codex archives are decoded once into a private, rate-limited cache that later runs reuse without writing."
read_when:
  - Changing how Spendwatch reads `.jsonl.zst` Codex archives.
  - Investigating Spendwatch disk writes, disk usage, or a Mac that froze during a report or capacity refresh.
  - Changing the Local Qwen 30-day refresh or any schedule that builds reports often.
---

# Compressed Codex rollouts

Codex compresses archived sessions to `.jsonl.zst`. Every Spendwatch reader
opens a rollout by path and reads it by offset, so an archive must exist as a
plain decoded file before it can be parsed.

## Why the cache exists

Releases before 15 November 2026 decoded every in-range archive into a new
temporary directory on each run and deleted it on exit. On Studio, one Local
Qwen 30-day refresh wrote and then deleted about 20 GB (47 GB of total disk
traffic) in 94 seconds, and the refresh ran every 30 minutes. On 13 and
15 November 2026 that load stalled the disk long enough for macOS's `logd`
watchdog to panic the Mac (`userspace watchdog timeout: no successful checkins
from logd`).

## Behaviour

- Each archive is decoded once into
  `~/.cache/spendwatch/codex-decoded/<entry>/<rollout>.jsonl`. You can override
  the location with `SPENDWATCH_CODEX_DECODED_CACHE`. Otherwise it uses
  `XDG_CACHE_HOME` when that is set. The directory is mode 0700, owned by the
  user, and is never a link. Decoded files are mode 0400.
- The entry name is a hash of the archive path and its identity (device,
  inode, size, modification time and change time). A changed archive gets a
  new entry. A later run reuses an entry only when the stored archive identity
  matches and the decoded file still has the identity it had when it was
  published. Any other entry is decoded again.
- Reuse writes no file data. It refreshes the entry directory's modification
  time at most once a day.
- Filling the cache is paced to 48 MiB/s by default. You can change the rate
  with `SPENDWATCH_DECODE_WRITE_BYTES_PER_SECOND`. A first run on a large
  history therefore takes longer, but cannot flood the disk.
- Entries are written to a `.staging-<pid>-*` directory and published with one
  rename. A run that times out keeps everything it has already published, so the
  next run continues from there. Staging directories from dead writers are removed.
- An entry that no run has used for 21 days is removed. Every report window is
  shorter than that, so only archives outside every window are removed.
- The old per-run `spendwatch-codex-zstd-*` temporary roots are still swept.

The cache holds roughly the decoded size of the archives in the longest report
window. On Studio in November 2026 that was about 15 to 20 GB.

## Quota-history export

The capacity-history export (`capacity-history-export`, in
`src/capacity-export.ts`) does not use the decoded cache above. It runs
`rg --search-zip` over both `*.jsonl` and `*.jsonl.zst` in one scan and
streams the matching lines, decoding each archive in memory as it is read.
A cache would keep all archives decoded on disk (about 15 to 20 GB on
Studio) for an export that runs several times a day over every archive,
so no temporary or decoded files are written for it.

The export resolves a `zstd` binary from `SPENDWATCH_ZSTD_BIN` when that
value's basename is `zstd`, then from `PATH`, then `/opt/homebrew/bin/zstd`,
then `/usr/local/bin/zstd`, and puts its directory first on the `PATH` it
passes to ripgrep. `SPENDWATCH_ZSTD_BIN` is authoritative only when its
basename is `zstd`: a missing or unusable override counts as no decoder and
does not fall back to another copy, while an override with any other name
is ignored and the normal lookup runs. Each candidate is probed once with
`--version` (cached per process), so a non-executable or otherwise broken
file named `zstd` counts as no decoder instead of letting ripgrep drop
every archive silently. When compressed rollouts are present and no usable
`zstd` is found, the export fails: a decoder fault affects every archive.
Presence is checked by a walk that follows symlinked directories (with a
visited set against loops) and treats an unreadable directory as "may
exist", so the export fails rather than assuming there are none. With only
plain files, the export works without `zstd`.

ripgrep is resolved from `/opt/homebrew/bin/rg`, then `/usr/local/bin/rg`,
then `PATH`. If no ripgrep is found and the path contains any `*.jsonl` or
`*.jsonl.zst` file (same walk rules), the export fails; it returns nothing
only when there is truly nothing to read. The scan passes `--no-config`,
so `RIPGREP_CONFIG_PATH` cannot change it. A broken scan never looks like a
complete export: if ripgrep is killed by a signal, or exits 2 or more with
no per-file skip parsed from stderr, the export throws (with a short stderr
excerpt). Exit 2 with parsed per-file skips stays a warning, and exits 0
and 1 are normal. One unreadable archive is logged as
`skipped or partly read <file>: <reason>` (a truncated archive contributes
its rows decoded before the break), plus a summary count, and the rest of
the export still runs.

The `capacity-history-export` help text names `.jsonl.zst` explicitly
(`export recoverable Codex quota history (plain and .jsonl.zst rollouts)
as sanitized JSONL`); the sync script checks `spendwatch --help` for that
substring before its one-time full upload, so an old binary that cannot
read compressed rollouts can never trigger it.

## Unreadable archives

One archive that cannot be read is skipped, and the rest of the export still
runs. An archive is unreadable when it is a malformed or truncated stream, when
`zstd` fails on it, when it is a link that is dangling or retargeted, or when it
changed while it was being read.

- The export logs one line per skipped file, with a time, the file name and the
  reason. It then logs a summary line with the count of distinct skipped files.
  Watch mode logs a file once, not on every poll.
- The count is also kept on the Codex source status (`skipped`) in the report
  result.
- The export still fails when the fault is the decoder or the cache, because
  that affects every archive: `zstd` cannot be started, the decoded cache is not
  a private directory, or the cache reached its size limit.
- A skipped file drops its calls from this export only. The archive keeps a
  month's stored totals unless a read sees at least as many observed calls and
  routed calls as the store (`fullerRead` in `src/spend-report-archive.ts`), so
  a skipped file never lowers a stored total. Tokens and cost move with the calls
  in the same row, so they are kept too. `test/robust-export.test.ts` checks this
  with a truncated archive.

## Regression guard

`test/codex-decoded-cache.test.ts` checks that a second run reuses the decoded
file with the same inode, modification time and change time. It also checks
that an altered or changed entry is decoded again, that fills are paced, and that
stale entries are swept.
