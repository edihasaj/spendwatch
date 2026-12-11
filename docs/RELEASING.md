---
summary: "One command that proves, and if needed performs, a Spendwatch production release as an overlay on the running image."
read_when:
  - Releasing a merged Spendwatch change to the Cloudflare production runtime.
  - Checking whether a merged change is live.
---

# Releasing Spendwatch

Production runs from a prebuilt image that is released as an **overlay on the
running image**, never rebuilt from `master` or from `runtime/` (an older image
can carry source that `master` has since changed). The manager runbook
`docs/spendwatch-cloudflare-2026-10-16.md` records each release.

```bash
cd ~/Projects/spendwatch && git checkout master && git pull --ff-only
tok=$(mktemp /tmp/spendwatch-token.XXXXXX) && chmod 600 "$tok"
(cd ~/Projects/calbraid/deploy/cloudflare &&
  CLOUDFLARE_ACCOUNT_ID=ef557fd30cdf86dfadc7331fa29cf064 \
  ./node_modules/.bin/wrangler auth token --json) > "$tok"
scripts/release-production.py --token-file "$tok" --dry-run   # lists the files it would overlay
scripts/release-production.py --token-file "$tok"; echo "exit $?"
trash "$tok"
```

For a change to the Manager capacity merge filter merged into `origin/main`, add
`--include-merge-filter` to both commands. It includes only that explicit runtime
file, checks the running and built file against the manifests, and counts it
toward the overlay's file limit. Leave the flag off for source-only releases.

What it does:

1. Reads the running revision from the protected health endpoint, pulls the
   runtime digest pinned in the Worker's production config, and compares its
   `/app/src` with `src/` at the checked-out commit. The container applications
   API can retain the original image name after a Worker release. Nothing
   differs means the release is already live and only the proof runs.
2. Refuses unless the image's source manifest reproduces the `release.ts` pin in
   the manager repo, and refuses to overlay more than `--max-files` (default 5)
   differing files or any deletion. This stops unreleased `master` changes from
   shipping by accident.
3. Overlays the differing files (mode 0644), updates their manifest hashes,
   rebuilds the compiled CLI, repackages the validator with the manager's
   `validator.Dockerfile`, and pushes both with a 15-minute registry credential.
4. Writes the new digests into the private Wrangler config (keeping a
   `.before-<revision>` copy for rollback), updates the `release.ts` pin, runs
   `wrangler deploy --keep-vars`, then suspends, waits 160 seconds and resumes.
5. Polls `status` until the runtime reports the new revision, then runs
   `spendwatch_control.py production verify` (seven routes, anonymous denial,
   notification identity).

The receipt is one JSON object. Exit status is non-zero unless the runtime is
ready on the expected revision, `verify` passed and the rollout is `completed`.
An HTTP 204 from resume alone is not release proof.

Afterwards commit the manager changes the run made (`release.ts`, the admission
evidence file) and add the release paragraph to the manager runbook.

Requirements: Docker Desktop, `gate-slot`, the manager repo (`MANAGER_DIR`), the
private Wrangler config and operator tokens it already uses, and a Cloudflare
token from `wrangler auth token`. Run the script with Homebrew's `python3`
(`/opt/homebrew/bin/python3 scripts/release-production.py …`): Xcode's Python
3.9 cannot import `datetime.UTC` in the manager's `spendwatch_control.py`. The
deploy step runs `wrangler` from `configs/spendwatch-cloudflare/node_modules`
in the manager repo, so run `npm ci` there once on a new Mac.

Status: the proof path and the overlay detection ran against production on
5 December 2026. The deploy path performs the same steps that released
`2caccbe` by hand that day, but it has not yet run end to end, so read its first
receipt before relying on it.
