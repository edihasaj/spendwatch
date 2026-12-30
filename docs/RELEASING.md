---
summary: "One command that proves, and if needed performs, a Spendwatch production release as a single-layer image built from the running one."
read_when:
  - Releasing a merged Spendwatch change to the Cloudflare production runtime.
  - Checking whether a merged change is live.
---

# Releasing Spendwatch

Production runs from a prebuilt image that is released as an **overlay on the
running image**, never rebuilt from `master` or from `runtime/` (an older image
can carry source that `master` has since changed). The finished files are then
copied into **one layer**, so releases do not stack up. The manager runbook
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
   `/app/src` with `src/` at the checked-out commit, plus `/app/package.json`
   and `/app/bun.lock` with the same pair at `git HEAD`. The container applications
   API can retain the original image name after a Worker release. Nothing
   differs means the release is already live and only the proof runs.
2. Refuses unless the image's source manifest reproduces the `release.ts` pin in
   the manager repo, and refuses to overlay more than `--max-files` (default 5)
   differing files or any deletion. This stops unreleased `master` changes from
   shipping by accident. A dependency file that disagrees with the running
   manifest (`source/app/package.json` or `source/app/bun.lock`) also stops the
   release. When either differs from `HEAD`, both are included under
   `dependency_files` in the dry-run and real receipts. Both count toward
   `--max-files` and the build records both hashes in the new image manifest.
3. Overlays the differing files (mode 0644), updates their manifest hashes,
   rebuilds the compiled CLI, repackages the validator with the manager's
   `validator.Dockerfile`, and pushes both with a 15-minute registry credential.
   When dependencies change, the build starts with a clean `/app/node_modules`,
   runs `bun install --frozen-lockfile --production --ignore-scripts` and
   recompiles the CLI even if the source is unchanged. Before pushing, the
   script verifies both file hashes and tests the installed web-push version
   and exports offline as the runtime user.
   The last build stage copies all files into one layer and restores the running
   image's configuration. The script stops before the push if the configuration
   differs, the CLI does not start or the image unpacks to more than 2 GB. It
   deploys the digest of the image it built, because a tag can still name an
   earlier build of the same revision.
4. Writes the new digests into the private Wrangler config (keeping a
   `.before-<revision>` copy for rollback), updates the `release.ts` pin, runs
   `wrangler deploy --keep-vars`, then suspends, waits 160 seconds and resumes.
5. Polls `status` until the runtime reports the new revision, then runs
   `spendwatch_control.py production verify` (seven routes, anonymous denial,
   notification identity).

If Cloudflare says the image can never fit the runtime's disk, or the new
revision is not ready about 15 minutes after the resume, the script reverts the
container rollout, restores the Wrangler config and the `release.ts` pin,
deploys the Worker again, resumes the previous version and exits non-zero. It
runs every step even if one fails, and the receipt lists each result. An expired
login is renewed on the way. A rollback by hand needs the same steps.
Deploying the old Worker config is not enough: Cloudflare keeps starting the
broken image until its rollout is reverted with
`POST /containers/applications/<id>/rollouts/<rollout>` and `{"action":"revert"}`.
On 22 December 2026 the 199th layer made the image too large to unpack, and
production was down for 27 minutes.

The runtime image in the private Worker configuration must match the latest
completed Cloudflare rollout, including its digest. Check the production
database tunnel in the Worker settings and the image entrypoint. The publisher
reads back the live service binding and database port before and after deployment. A matching
source revision can still refer to an older image without the tunnel. If these
checks fail, reconcile the private deployment inputs with the working deployment
before running the dry run again. A reverted attempt cannot hide a newer
in-progress rollout. Each attempt saves its own rollback copy.

The publisher allows two minutes for rollout finalization. It retries application
verification twice, then rolls back on a persistent failure. A different target
digest stops the publisher for investigation to avoid undoing a concurrent release.
Rollback stops the failed instance, resumes the previous revision and checks it again.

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
