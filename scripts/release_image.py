"""Build a single-layer Spendwatch image from the verified live filesystem."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from subprocess import CompletedProcess
from typing import Callable

DEPENDENCIES = ("package.json", "bun.lock")


def dependency_files(live: Path, head: Path, manifest: dict[str, str]) -> list[str]:
    """Keep the project manifest and lock together, including on a lock-only change."""
    changed = False
    for name in DEPENDENCIES:
        original = (live / name).read_bytes()
        if hashlib.sha256(original).hexdigest() != manifest.get("source/app/" + name):
            raise ValueError(f"running image {name} does not match its manifest")
        if (head / name).read_bytes() != original:
            changed = True
    return list(DEPENDENCIES) if changed else []


def overlay_recipe(has_source: bool, dependencies: bool) -> str:
    steps = ["ARG BASE", "FROM ${BASE} AS overlay"]
    if has_source or dependencies:
        steps.append("COPY --chmod=0644 overlay/ /app/")
    steps.append("COPY --chmod=0644 source-manifest.json /app/.spendwatch-source-manifest.json")
    if dependencies:
        steps.append("RUN cd /app && rm -rf /app/node_modules && bun install --frozen-lockfile --production --ignore-scripts")
    if has_source or dependencies:
        steps.append("RUN cd /app && bun build src/cli.ts --compile --outfile /opt/spendwatch-bin/spendwatch && chmod -R go+rX /app /opt/spendwatch-bin")
    return "\n".join(steps) + "\n"


OVERLAY = overlay_recipe(True, False)


def verify_dependencies(image: str, manifest: dict[str, str], run: Callable[..., CompletedProcess[str]]) -> None:
    """Check both metadata files and the push module offline before pushing either image."""
    result = run("run", "--rm", "--platform", "linux/amd64", "--network=none",
                 "--workdir", "/app", "--entrypoint", "/usr/bin/sha256sum", image, *DEPENDENCIES)
    actual = result.stdout.splitlines()
    if result.returncode or actual != [f"{manifest['source/app/' + name]}  {name}" for name in DEPENDENCIES]:
        raise ValueError("built image dependency files differ from the release manifest")
    check = ('import * as push from "web-push"; '
             'const expected = (await Bun.file("package.json").json()).dependencies["web-push"]; '
             'const actual = (await Bun.file("node_modules/web-push/package.json").json()).version; '
             'if (!Bun.semver.satisfies(actual, expected)) process.exit(1); '
             'if (![push.generateVAPIDKeys, push.setVapidDetails, push.sendNotification]'
             '.every(f => typeof f === "function")) process.exit(1)')
    if run("run", "--rm", "--platform", "linux/amd64", "--network=none", "--user", "10001:10001", "--workdir", "/app",
           "--entrypoint", "/usr/local/bin/bun", image, "-e", check).returncode:
        raise ValueError("web-push version or exports failed verification in the built image")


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
