#!/usr/bin/env python3
"""Release Spendwatch production as an overlay on the running image, or prove it is live.

The running image is the authority: its `/app/src` is compared with this commit.
An explicitly opted-in Manager capacity merge filter is compared as well.
No difference means the release is already live and only the proof runs.
Otherwise the differing files (at most --max-files) are overlaid on the
running runtime image and flattened to one layer, the validator is repackaged,
both are pushed, the Worker is deployed, and the runtime is suspended, resumed
and read back. An image Cloudflare cannot start is rolled back. Prints one JSON
receipt and exits non-zero without proof. See docs/RELEASING.md.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable

ACCOUNT = "ef557fd30cdf86dfadc7331fa29cf064"
REGISTRY = f"registry.cloudflare.com/{ACCOUNT}/spendwatch-cloudflare"
REPO = Path(__file__).resolve().parent.parent
HOME = Path.home()
MANAGER = Path(os.environ.get("MANAGER_DIR", HOME / "Projects/manager"))
WRANGLER_CONFIG = Path(os.environ.get("SPENDWATCH_WRANGLER_CONFIG",
                       HOME / ".local/state/spendwatch-completeness-repair-20261020/release/production-wrangler.private.json"))
NODE_PATH = f"{HOME}/.local/share/node/current/bin:/opt/homebrew/bin:{os.environ['PATH']}"
DOCKER = "/Applications/Docker.app/Contents/Resources"
MANIFEST = ".spendwatch-source-manifest.json"
MERGE_FILTER = "merge-capacity.jq"
MERGE_FILTER_SOURCE = "scripts/spendwatch/merge-capacity.jq"
OVERLAY = """ARG BASE
FROM ${BASE} AS overlay
COPY --chmod=0644 overlay/ /app/
COPY --chmod=0644 source-manifest.json /app/.spendwatch-source-manifest.json
RUN cd /app && bun build src/cli.ts --compile --outfile /opt/spendwatch-bin/spendwatch && chmod -R go+rX /app /opt/spendwatch-bin
"""
RUNTIME_APP = "spendwatch-eu-spendwatchruntime"
# The runtime's Cloudflare disk is 8 GB, the most its memory allows, and must
# hold the pulled and the unpacked layers. The files themselves need ~0.5 GB.
MAX_UNPACKED_BYTES = 2_000_000_000


def fail(message: str) -> None:
    print(json.dumps({"ok": False, "error": message}))
    sys.exit(1)


def run(cmd: list[str], **kwargs) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, text=True, capture_output=True, **kwargs)


class Cloudflare:
    def __init__(self, token_file: Path) -> None:
        raw = token_file.read_text().strip()
        self.token = json.loads(raw)["token"] if raw.startswith("{") else raw

    def api(self, path: str, method: str = "GET", body: dict | None = None):
        request = urllib.request.Request(
            f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT}/{path}", method=method,
            data=None if body is None else json.dumps(body).encode(),
            headers={"Content-Type": "application/json",
                     "User-Agent": "spendwatch-release/1"})  # Cloudflare 403s Python's default agent.
        for attempt in (1, 2):
            request.add_header("Authorization", f"Bearer {self.token}")
            try:
                with urllib.request.urlopen(request, timeout=60) as response:
                    return json.load(response)["result"]
            except urllib.error.HTTPError as error:
                # The wrangler login lasts about an hour and can run out during a release.
                if attempt == 2 or error.code not in (401, 403) or not self.refresh():
                    raise

    def refresh(self) -> bool:
        env = {key: value for key, value in os.environ.items() if key != "CLOUDFLARE_API_TOKEN"}
        result = run(["./node_modules/.bin/wrangler", "auth", "token", "--json"],
                     cwd=MANAGER / "configs/spendwatch-cloudflare",
                     env=dict(env, CLOUDFLARE_ACCOUNT_ID=ACCOUNT, PATH=NODE_PATH))
        try:
            self.token = json.loads(result.stdout)["token"]
        except (ValueError, KeyError):
            return False
        return True

    def application(self, name: str) -> dict:
        found = [a for a in self.api("containers/applications") if a["name"] == name]
        if not found:
            fail("container application not found: " + name)
        return found[0]

    def rollout(self, app: dict) -> dict:
        return self.api(f"containers/applications/{app['id']}/rollouts")[0]

    def revert_rollout(self, app: dict, digest: str) -> str | None:
        """Stop the newest rollout if it is still introducing this image."""
        rollout = self.rollout(app)
        target = str((rollout.get("target_configuration") or {}).get("image"))
        if rollout["status"] != "progressing" or not target.endswith(digest):
            return f"not needed, the newest rollout is {rollout['status']}"
        self.api(f"containers/applications/{app['id']}/rollouts/{rollout['id']}", "POST", {"action": "revert"})
        status = self.rollout(app)["status"]
        return None if status == "reverted" else "rollout is " + status


class Docker:
    """Docker with a throwaway config holding a short-lived registry credential."""

    def __init__(self, cf: Cloudflare, push: bool) -> None:
        self.env = dict(os.environ, PATH=f"{DOCKER}/bin:{os.environ['PATH']}")
        self.config = tempfile.mkdtemp(prefix="spendwatch-registry-", dir="/tmp")
        os.chmod(self.config, 0o700)
        os.symlink(f"{DOCKER}/cli-plugins", f"{self.config}/cli-plugins")
        host = run(["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], env=self.env).stdout.strip()
        self.env.update(DOCKER_CONFIG=self.config, DOCKER_HOST=host)
        credential = cf.api("containers/registries/registry.cloudflare.com/credentials", "POST",
                            {"expiration_minutes": 15, "permissions": ["pull", "push"] if push else ["pull"]})
        auth = base64.b64encode(f"{credential['username']}:{credential['password']}".encode()).decode()
        del credential
        Path(self.config, "config.json").write_text(json.dumps({"auths": {"registry.cloudflare.com": {"auth": auth}}}))

    def close(self) -> None:
        shutil.rmtree(self.config, ignore_errors=True)

    def run(self, *args: str, **kwargs) -> subprocess.CompletedProcess:
        return run(["docker", *args], env=self.env, **kwargs)

    def pull(self, image: str) -> None:
        if self.run("pull", "-q", "--platform", "linux/amd64", image).returncode:
            fail("could not pull " + image)

    def image_config(self, image: str) -> dict:
        inspected = self.run("image", "inspect", "--platform", "linux/amd64", "--format", "{{json .Config}}", image)
        if inspected.returncode:
            fail("could not read the configuration of " + image)
        # Docker leaves unset fields out or empty, depending on how the image was made; ArgsEscaped is only for Windows.
        return {key: value for key, value in json.loads(inspected.stdout).items() if value and key != "ArgsEscaped"}

    def unpacked_bytes(self, image: str) -> int:
        history = self.run("history", "--human=false", "--format", "{{.Size}}", image)
        if history.returncode:
            fail("could not read the layer sizes of " + image)
        return sum(int(size) for size in history.stdout.split())

    def extract(self, image: str, destination: Path) -> None:
        created = self.run("create", "--platform", "linux/amd64", image, "/bin/true")
        if created.returncode:
            fail("could not create a temporary container from the running image")
        container = created.stdout.strip()
        try:
            for source in ("src", MANIFEST):
                copied = subprocess.run(
                    ["docker", "cp", f"{container}:/app/{source}", "-"], env=self.env, capture_output=True,
                )
                if copied.returncode:
                    fail(f"could not read /app/{source}")
                with tarfile.open(fileobj=io.BytesIO(copied.stdout)) as archive:
                    for member in archive:
                        path = Path(member.name)
                        if path.is_absolute() or ".." in path.parts or path.parts[0] != source:
                            fail("unexpected path in image source archive")
                        if member.isdir():
                            continue
                        if not member.isfile():
                            fail("unexpected link in image source archive")
                        handle = archive.extractfile(member)
                        if handle is None:
                            fail("unreadable file in image source archive")
                        target = destination / path
                        target.parent.mkdir(parents=True, exist_ok=True)
                        with handle, target.open("wb") as output:
                            shutil.copyfileobj(handle, output)
        finally:
            self.run("rm", container)

    def push(self, tag: str) -> str:
        for _ in range(8):  # The registry sometimes answers "blob unknown"; a retry succeeds.
            if self.run("push", tag).returncode == 0:
                break
            time.sleep(5)
        else:
            fail("push failed: " + tag)
        # Never ask the registry which image a tag names: a second build of the same revision reuses the tag, and
        # Cloudflare answered with the first build's digest, so the wrong image was deployed on 22 December 2026.
        digest = built_digest(self.run("image", "inspect", "--format", "{{json .RepoDigests}}", tag).stdout)
        if digest is None or self.run("buildx", "imagetools", "inspect", f"{REGISTRY}@{digest}").returncode:
            fail("the registry does not hold the image built as " + tag)
        return digest


def built_digest(repo_digests: str) -> str | None:
    """The digest of a local image in our registry, from Docker's RepoDigests."""
    digests = {name.split("@")[1] for name in json.loads(repo_digests or "[]") if name.startswith(REGISTRY + "@")}
    return digests.pop() if len(digests) == 1 else None


def tree(root: Path) -> dict[str, str]:
    return {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted(root.rglob("*")) if p.is_file()}


def revision(manifest: dict[str, str]) -> str:
    return hashlib.sha256("".join(manifest[k] for k in sorted(manifest)).encode()).hexdigest()


def release_pin() -> str:
    source = (MANAGER / "configs/spendwatch-cloudflare/release.ts").read_text()
    return json.loads(source.split("=", 1)[1].split(" as const;", 1)[0])["production"]


def control(operation: str) -> dict:
    result = run([sys.executable, "spendwatch_control.py", "production", operation], cwd=MANAGER / "scripts/ops-apps-cloudflare")
    if result.returncode:
        return {"error": (result.stderr.strip().splitlines() or [""])[-1][:200]}
    return json.loads(result.stdout.strip().splitlines()[-1])


def configured_runtime_image() -> str:
    config = json.loads(WRANGLER_CONFIG.read_text())
    images = [container["image"] for container in config["containers"]
              if container["class_name"] == "SpendwatchRuntime"]
    if len(images) != 1 or not images[0].startswith(f"{REGISTRY}@sha256:"):
        fail("production Worker config has no pinned Spendwatch runtime image")
    return images[0]


def serving_revision() -> str:
    runtime = control("status").get("runtime", {})
    if not runtime.get("ready"):
        fail("production runtime is not ready")
    return runtime.get("revision", "")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--token-file", type=Path, required=True)
    parser.add_argument("--max-files", type=int, default=5, help="refuse to overlay more differing files than this")
    parser.add_argument("--include-merge-filter", action="store_true",
                        help="also overlay the committed Manager capacity merge filter if it differs")
    parser.add_argument("--dry-run", action="store_true", help="report the overlay set and stop before building")
    options = parser.parse_args()
    sha = run(["git", "rev-parse", "HEAD"], cwd=REPO).stdout.strip()
    if run(["git", "status", "--porcelain", "--", "src", "package.json", "bun.lock"], cwd=REPO).stdout.strip():
        fail("src, package.json or bun.lock has uncommitted changes")
    run(["git", "fetch", "-q", "origin", "master"], cwd=REPO)
    if run(["git", "merge-base", "--is-ancestor", "HEAD", "origin/master"], cwd=REPO).returncode:
        fail("HEAD is not contained in origin/master")
    cf = Cloudflare(options.token_file)
    expected_revision = release_pin()
    if serving_revision() != expected_revision:
        fail("the serving runtime does not match the release.ts pin")
    # Cloudflare's applications API can report the original image even when
    # the Worker is serving a later digest. Use the Worker's pinned image and
    # independently match its manifest to the currently serving revision.
    base = configured_runtime_image()
    work = Path(tempfile.mkdtemp(prefix="spendwatch-release-", dir="/tmp"))
    docker = Docker(cf, push=not options.dry_run)
    try:
        docker.pull(base)
        live = work / "live"
        live.mkdir()
        docker.extract(base, live)
        head = work / "head"
        head.mkdir()
        subprocess.run(f"git archive {sha} src | tar -x -C {head}", shell=True, cwd=REPO, check=True)
        manifest = json.loads((live / MANIFEST).read_text())
        if revision(manifest) != expected_revision:
            fail("running image manifest does not match the release.ts pin")
        live_src, head_src = tree(live / "src"), tree(head / "src")
        changed = sorted(k for k in live_src.keys() | head_src.keys() if live_src.get(k) != head_src.get(k))
        merge_filter = None
        manager_revision = None
        if options.include_merge_filter:
            if run(["git", "status", "--porcelain", "--", MERGE_FILTER_SOURCE], cwd=MANAGER).stdout.strip():
                fail("Manager capacity merge filter has uncommitted changes")
            if run(["git", "fetch", "-q", "origin", "main"], cwd=MANAGER).returncode:
                fail("could not fetch Manager origin/main")
            manager_head = run(["git", "rev-parse", "origin/main"], cwd=MANAGER)
            if manager_head.returncode:
                fail("could not resolve Manager origin/main")
            manager_revision = manager_head.stdout.strip()
            committed = subprocess.run(["git", "show", f"{manager_revision}:{MERGE_FILTER_SOURCE}"],
                                       cwd=MANAGER, capture_output=True)
            if committed.returncode:
                fail("could not read capacity merge filter from Manager origin/main")
            observed = docker.run("run", "--rm", "--platform", "linux/amd64", "--network=none",
                                  "--entrypoint", "/usr/bin/sha256sum", base, "/opt/spendwatch/merge-capacity.jq")
            if observed.returncode or observed.stdout.split()[0:1] != [manifest.get(MERGE_FILTER)]:
                fail("running image capacity merge filter does not match its manifest")
            candidate = committed.stdout
            if hashlib.sha256(candidate).hexdigest() != manifest[MERGE_FILTER]:
                merge_filter = candidate
        runtime_files = [MERGE_FILTER] if merge_filter is not None else []
        has_changes = bool(changed or runtime_files)
        receipt = {"source": sha, "base_image": base, "changed_files": changed,
                   "runtime_files": runtime_files, "deployed_by_this_run": False}
        if manager_revision is not None:
            receipt["manager_source"] = manager_revision
        if len(changed) + len(runtime_files) > options.max_files or any(k not in head_src for k in changed):
            fail(f"refusing to overlay {len(changed) + len(runtime_files)} files (max {options.max_files}) or a deletion: {(changed + runtime_files)[:10]}")
        if has_changes and not options.dry_run:
            receipt.update(deploy(cf, docker, work, base, manifest, changed, head, merge_filter))
        elif has_changes:
            print(json.dumps({"ok": True, "dry_run": True, **receipt}))
            return
        status = control("status").get("runtime", {})
        verify = control("verify")
        pin = revision(manifest) if not has_changes else receipt["revision"]
        app = cf.application(RUNTIME_APP)
        rollout = cf.rollout(app)
        ok = (status.get("ready") and status.get("revision") == pin and "error" not in verify
              and rollout["status"] == "completed")
        receipt.update(ok=bool(ok), live_revision=status.get("revision"), pin=pin, image=receipt.get("runtime_image", base),
                       rollout=rollout["id"], rollout_status=rollout["status"], routes=verify.get("routes"))
        print(json.dumps(receipt))
        sys.exit(0 if ok else 1)
    finally:
        docker.close()
        shutil.rmtree(work, ignore_errors=True)


def single_layer(config: dict) -> str:
    """Final build stage that copies the finished files into one layer.

    Every release used to add its layers, with an 80 MB CLI, to the running
    image. On 22 December 2026, at 199 layers, Cloudflare could no longer
    unpack it. Copying the files alone would drop the image configuration.
    """
    def quote(value: str) -> str:  # Docker expands $NAME and does not know \\u escapes.
        return json.dumps(value, ensure_ascii=False).replace("$", "\\$")

    lines = ["FROM scratch", "COPY --from=overlay / /"]
    for variable in config.get("Env") or []:
        name, value = variable.split("=", 1)
        lines.append(f"ENV {name}={quote(value)}")
    lines += [f"LABEL {quote(name)}={quote(value)}" for name, value in sorted((config.get("Labels") or {}).items())]
    lines += [f"EXPOSE {port}" for port in sorted(config.get("ExposedPorts") or {})]
    if config.get("WorkingDir"):
        lines.append("WORKDIR " + config["WorkingDir"])
    if config.get("User"):
        lines.append("USER " + config["User"])
    for name in ("Entrypoint", "Cmd"):
        if config.get(name):
            lines.append(f"{name.upper()} {json.dumps(config[name], ensure_ascii=False)}")
    return "\n".join(lines) + "\n"


def image_never_starts(app: dict, digest: str) -> str | None:
    """Cloudflare's message when this image can never fit the disk. Other pull errors may pass."""
    for error in (app.get("health") or {}).get("errors") or []:
        event = error.get("event") or {}
        details = event.get("details") or {}
        # Cloudflare really spells it "ToSmall".
        if details.get("type") == "ImagePullRequestedDiskSizeToSmall" and digest in str(details.get("image")):
            return str(event.get("message"))
    return None


def resume_until_ready(expected: str, broken=lambda: None) -> str | None:
    """Resume the runtime and wait for this revision. Returns why it did not come up, if so."""
    # The runtime answers 503 while its container is still starting, so a refused resume is retried. The revision check
    # below is the real proof either way: twice on 8 December the resume failed and the runtime came up on its own.
    for _ in range(12):
        if control("resume").get("status") in (200, 204):
            break
        if reason := broken():
            return reason
        time.sleep(15)
    for _ in range(40):  # A 204 from resume is not proof; wait for the expected revision to be reported.
        status = control("status").get("runtime") or {}
        if status.get("ready") and status.get("revision") == expected:
            return None
        if reason := broken():
            return reason
        time.sleep(20)
    return "the runtime did not become ready on revision " + expected[:12]


def attempt_all(steps: list[tuple[str, Callable[[], object]]]) -> dict[str, str]:
    """Run every step, also after one fails: a half-done rollback keeps production down."""
    results = {}
    for name, step in steps:
        try:
            outcome = step()
            results[name] = "ok" if outcome in (None, True) else str(outcome)
        except (Exception, SystemExit) as error:  # noqa: BLE001
            results[name] = f"{type(error).__name__}: {error}"
    return results


def deploy(cf: Cloudflare, docker: Docker, work: Path, base: str, manifest: dict[str, str],
           changed: list[str], head: Path, merge_filter: bytes | None = None) -> dict:
    revision_before_overlay = revision(manifest)
    overlay = work / "ctx/overlay"
    overlay.mkdir(parents=True)
    for name in changed:
        target = overlay / "src" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(head / "src" / name, target)
        manifest["source/app/src/" + name] = hashlib.sha256(target.read_bytes()).hexdigest()
    # A runtime-filter-only release leaves the existing compiled CLI untouched.
    dockerfile = OVERLAY if changed else (
        "ARG BASE\nFROM ${BASE} AS overlay\n"
        "COPY --chmod=0644 source-manifest.json /app/.spendwatch-source-manifest.json\n"
    )
    if merge_filter is not None:
        (work / "ctx" / MERGE_FILTER).write_bytes(merge_filter)
        manifest[MERGE_FILTER] = hashlib.sha256(merge_filter).hexdigest()
        dockerfile += "COPY --chmod=0644 merge-capacity.jq /opt/spendwatch/merge-capacity.jq\n"
    image_config = docker.image_config(base)
    dockerfile += single_layer(image_config)
    (work / "ctx/source-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    (work / "ctx/Dockerfile").write_text(dockerfile)
    new_revision = revision(manifest)
    tag = f"{REGISTRY}:runtime-{new_revision[:12]}"
    validator_tag = f"{REGISTRY}:validator-{new_revision[:12]}"
    steps = [["gate-slot", "--", "docker", "buildx", "build", "--platform", "linux/amd64", "--load",
              "--build-arg", f"BASE={base}", "-t", tag, str(work / "ctx")]]
    (work / "vctx").mkdir()
    shutil.copyfile(MANAGER / "configs/spendwatch-cloudflare/validator.Dockerfile", work / "vctx/Dockerfile")
    steps.append(["gate-slot", "--", "docker", "buildx", "build", "--platform", "linux/amd64", "--load",
                  "--build-arg", f"RUNTIME_IMAGE={tag}", "-t", validator_tag, str(work / "vctx")])
    for step in steps:
        built = run(step, env=docker.env)
        if built.returncode:
            fail("image build failed: " + (built.stderr.strip().splitlines() or [""])[-1][:200])
    if docker.image_config(tag) != image_config:
        fail("the single-layer image does not keep the runtime configuration of the running image")
    if docker.run("run", "--rm", "--platform", "linux/amd64", "--network=none",
                  "--entrypoint", "/opt/spendwatch-bin/spendwatch", tag, "--version").returncode:
        fail("the CLI in the built image does not start")
    unpacked = docker.unpacked_bytes(tag)  # Docker reports 0 until the image has run once, as it just did.
    if not 0 < unpacked <= MAX_UNPACKED_BYTES:
        fail(f"the built image unpacks to {unpacked} bytes (max {MAX_UNPACKED_BYTES})")
    if merge_filter is not None:
        observed = docker.run("run", "--rm", "--platform", "linux/amd64", "--network=none",
                              "--entrypoint", "/usr/bin/sha256sum", tag, "/opt/spendwatch/merge-capacity.jq")
        if observed.returncode or observed.stdout.split()[0:1] != [manifest[MERGE_FILTER]]:
            fail("built image capacity merge filter does not match the release manifest")
    runtime_digest, validator_digest = docker.push(tag), docker.push(validator_tag)
    if configured_runtime_image() != base or serving_revision() != revision_before_overlay or release_pin() != revision_before_overlay:
        fail("production changed while images were building; rerun the release from the new live revision")
    config = json.loads(WRANGLER_CONFIG.read_text())
    backup = WRANGLER_CONFIG.with_name(WRANGLER_CONFIG.name.replace(".private.json", f".before-{new_revision[:8]}.private.json"))
    shutil.copy2(WRANGLER_CONFIG, backup)
    for container in config["containers"]:
        digest = runtime_digest if container["class_name"] == "SpendwatchRuntime" else validator_digest
        container["image"] = f"{REGISTRY}@{digest}"
    WRANGLER_CONFIG.write_text(json.dumps(config, indent=2))
    pin_file = MANAGER / "configs/spendwatch-cloudflare/release.ts"
    pin_file.write_text(pin_file.read_text().replace(release_pin(), new_revision))

    def deploy_worker() -> str | None:
        cf.application(RUNTIME_APP)  # Renews the token if it ran out.
        env = dict(os.environ, CLOUDFLARE_ACCOUNT_ID=ACCOUNT, CLOUDFLARE_API_TOKEN=cf.token, PATH=NODE_PATH)
        result = run(["./node_modules/.bin/wrangler", "deploy", "--config", str(WRANGLER_CONFIG), "--keep-vars"],
                     cwd=MANAGER / "configs/spendwatch-cloudflare", env=env)
        return "wrangler deploy failed" if result.returncode else None

    def restore_files() -> None:
        shutil.copy2(backup, WRANGLER_CONFIG)
        pin_file.write_text(pin_file.read_text().replace(new_revision, revision_before_overlay))

    def broken() -> str | None:
        try:
            return image_never_starts(cf.application(RUNTIME_APP), runtime_digest)
        except (OSError, SystemExit):  # A failed read says nothing about the image; the wait below still ends.
            return None

    def roll_back(reason: str) -> None:
        # The Worker deploy alone does not stop a rollout: Cloudflare keeps
        # starting the broken image until the rollout itself is reverted.
        results = attempt_all([
            ("revert rollout", lambda: cf.revert_rollout(cf.application(RUNTIME_APP), runtime_digest)),
            ("restore config and pin", restore_files),
            ("deploy previous Worker", deploy_worker),
            ("resume previous revision", lambda: resume_until_ready(revision_before_overlay)),
        ])
        fail(f"release failed: {reason}. Rollback to {revision_before_overlay[:12]}: {results}. Config backup: {backup}")

    if (failure := deploy_worker()) is not None:
        roll_back(failure)
    control("suspend")  # Speeds up the switch; a refusal is fine, because the wait below decides.
    failure = None
    for _ in range(8):
        time.sleep(20)
        if failure := broken():
            break
    if failure := failure or resume_until_ready(new_revision, broken):
        roll_back(failure)
    return {"deployed_by_this_run": True, "revision": new_revision, "runtime_image": f"{REGISTRY}@{runtime_digest}",
            "validator_image": f"{REGISTRY}@{validator_digest}", "rollback_config": str(backup)}


if __name__ == "__main__":
    main()
