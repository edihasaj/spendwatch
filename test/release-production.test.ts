import { expect, test } from "bun:test";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "../scripts/release-production.py");

function release(expression: string, input: unknown): unknown {
  const program = `
import importlib.util, json, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("release", sys.argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
data = json.load(sys.stdin)
print(json.dumps(${expression}))
`;
  const run = Bun.spawnSync(["python3", "-c", program, SCRIPT], { stdin: Buffer.from(JSON.stringify(input)) });
  expect(run.stderr.toString()).toBe("");
  return JSON.parse(run.stdout.toString());
}

test("a release image is one layer that keeps the running image's configuration", () => {
  const dockerfile = release("release.single_layer(data)", {
    Env: ["PATH=/usr/bin:/bin", "FORMULA=a=$b \"c\""],
    Labels: { title: "bundler – all in one" },
    ExposedPorts: { "8899/tcp": {}, "3002/tcp": {} },
    WorkingDir: "/app",
    Entrypoint: ["/venv/bin/python", "/boot.py"],
  }) as string;
  expect(dockerfile.split("\n")).toEqual([
    "FROM scratch",
    "COPY --from=overlay / /",
    'ENV PATH="/usr/bin:/bin"',
    'ENV FORMULA="a=\\$b \\"c\\""',
    'LABEL "title"="bundler – all in one"',
    "EXPOSE 3002/tcp",
    "EXPOSE 8899/tcp",
    "WORKDIR /app",
    'ENTRYPOINT ["/venv/bin/python", "/boot.py"]',
    "",
  ]);
  expect(release("release.OVERLAY", {})).toContain("FROM ${BASE} AS overlay");
});

test("only an image that can never fit the disk stops a release early", () => {
  const app = (image: string, type: string) => ({
    health: { errors: [{ event: { name: "ImagePullError", message: "no room", details: { image, type } } }] },
  });
  const error = (value: unknown) => release('release.image_never_starts(data, "sha256:new")', value);
  expect(error(app("registry/x@sha256:new", "ImagePullRequestedDiskSizeToSmall"))).toBe("no room");
  expect(error(app("registry/x@sha256:new", "Other"))).toBeNull();
  expect(error(app("registry/x@sha256:old", "ImagePullRequestedDiskSizeToSmall"))).toBeNull();
  expect(error({ health: { errors: [] } })).toBeNull();
  expect(error({})).toBeNull();
});

test("a rollback runs every step when one of them fails", () => {
  const steps = '[("revert", lambda: 1 / 0), ("exit", lambda: sys.exit(1)), ("config", lambda: None), ("resume", lambda: "not ready")]';
  expect(release(`release.attempt_all(${steps})`, {})).toEqual({
    revert: "ZeroDivisionError: division by zero",
    exit: "SystemExit: 1",
    config: "ok",
    resume: "not ready",
  });
});

test("a release stops waiting for a revision that never becomes ready", () => {
  const wait = (status: object, broken: string) => release(
    `[setattr(release.time, "sleep", lambda s: None), setattr(release, "control", lambda op: data), release.resume_until_ready("new", ${broken})][-1]`,
    { status: 204, runtime: status },
  );
  expect(wait({ ready: true, revision: "new" }, "lambda: None")).toBeNull();
  expect(wait({ ready: true, revision: "old" }, "lambda: None")).toContain("did not become ready");
  expect(wait({ running: false }, 'lambda: "no room"')).toBe("no room");
});

test("an expired Cloudflare login is renewed once and the call repeated", () => {
  const program = `(lambda calls: (
    setattr(release.Cloudflare, "refresh", lambda self: setattr(self, "token", "fresh") or True),
    setattr(release.urllib.request, "urlopen", lambda request, timeout: (
      calls.append(request.get_header("Authorization")),
      __import__("io").BytesIO(b'{"result": "fine"}') if calls[-1] == "Bearer fresh"
      else (_ for _ in ()).throw(release.urllib.error.HTTPError("u", 401, "expired", {}, None)))[-1]),
    setattr(release.Cloudflare, "__init__", lambda self: setattr(self, "token", "stale")),
    release.Cloudflare().api("x"), calls)[-2:])([])`.replace(/\n\s*/g, " ");
  expect(release(program, {})).toEqual(["fine", ["Bearer stale", "Bearer fresh"]]);
});

function dependencyFiles(
  live: Record<string, string>,
  head: Record<string, string>,
  manifest?: Record<string, string>,
): unknown {
  const program = `
import importlib.util, json, sys, hashlib, tempfile
from pathlib import Path
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("release", sys.argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
data = json.load(sys.stdin)
def write(root, files):
    for name, content in files.items():
        (root / name).write_text(content)
with tempfile.TemporaryDirectory() as td:
    live_dir, head_dir = Path(td) / "live", Path(td) / "head"
    live_dir.mkdir(); head_dir.mkdir()
    write(live_dir, data["live"]); write(head_dir, data["head"])
    manifest = data["manifest"] if data["manifest"] is not None else {
        "source/app/" + name: hashlib.sha256(content.encode()).hexdigest()
        for name, content in data["live"].items()}
    try:
        print(json.dumps(release.dependency_files(live_dir, head_dir, manifest)))
    except ValueError as error:
        print(json.dumps({"error": str(error)}))
`;
  const run = Bun.spawnSync(["python3", "-c", program, SCRIPT], {
    stdin: Buffer.from(JSON.stringify({ live, head, manifest: manifest ?? null })),
  });
  expect(run.stderr.toString()).toBe("");
  return JSON.parse(run.stdout.toString());
}

const LIVE_DEPS = { "package.json": '{"name": "spendwatch"}\n', "bun.lock": '{"lock": "old"}\n' };

test("dependency files are unchanged when both match the running manifest and HEAD", () => {
  expect(dependencyFiles(LIVE_DEPS, { ...LIVE_DEPS })).toEqual([]);
});

test("a change to either dependency file includes both, together", () => {
  expect(dependencyFiles(LIVE_DEPS, { ...LIVE_DEPS, "package.json": '{"name": "spendwatch", "version": "2"}\n' }))
    .toEqual(["package.json", "bun.lock"]);
  expect(dependencyFiles(LIVE_DEPS, { ...LIVE_DEPS, "bun.lock": '{"lock": "new"}\n' }))
    .toEqual(["package.json", "bun.lock"]);
  expect(dependencyFiles(LIVE_DEPS, { "package.json": "changed\n", "bun.lock": "changed too\n" }))
    .toEqual(["package.json", "bun.lock"]);
});

test("a dependency file that disagrees with the running manifest stops the release", () => {
  expect(dependencyFiles(LIVE_DEPS, { ...LIVE_DEPS }, { "source/app/package.json": "0".repeat(64), "source/app/bun.lock": "0".repeat(64) }))
    .toEqual({ error: "running image package.json does not match its manifest" });
  const packageHash = new Bun.CryptoHasher("sha256").update(LIVE_DEPS["package.json"]).digest("hex");
  expect(dependencyFiles(LIVE_DEPS, { ...LIVE_DEPS }, { "source/app/package.json": packageHash }))
    .toEqual({ error: "running image bun.lock does not match its manifest" });
});

test("the overlay recipe reinstalls and rebuilds the CLI only for changed dependencies", () => {
  const recipe = (hasSource: boolean, dependencies: boolean) =>
    release(`release.overlay_recipe(${hasSource ? "True" : "False"}, ${dependencies ? "True" : "False"})`, {}) as string;
  const lines = (value: string) => value.split("\n").filter(Boolean);
  const install = "RUN cd /app && rm -rf /app/node_modules && bun install --frozen-lockfile --production --ignore-scripts";
  const build = "RUN cd /app && bun build src/cli.ts --compile --outfile /opt/spendwatch-bin/spendwatch && chmod -R go+rX /app /opt/spendwatch-bin";

  const neither = lines(recipe(false, false));
  expect(neither).toEqual([
    "ARG BASE",
    "FROM ${BASE} AS overlay",
    "COPY --chmod=0644 source-manifest.json /app/.spendwatch-source-manifest.json",
  ]);

  const sourceOnly = lines(recipe(true, false));
  expect(sourceOnly).toContain("COPY --chmod=0644 overlay/ /app/");
  expect(sourceOnly).not.toContain(install);
  expect(sourceOnly).toContain(build);

  const dependenciesOnly = lines(recipe(false, true));
  expect(dependenciesOnly).toContain("COPY --chmod=0644 overlay/ /app/");
  expect(dependenciesOnly).toContain(install);
  expect(dependenciesOnly).toContain(build);
  expect(dependenciesOnly.indexOf(install)).toBeLessThan(dependenciesOnly.indexOf(build));

  const both = lines(recipe(true, true));
  expect(both.filter((line) => line === install)).toHaveLength(1);
  expect(both.filter((line) => line === build)).toHaveLength(1);
  expect(both.indexOf(install)).toBeLessThan(both.indexOf(build));
  expect(release("release.OVERLAY", {})).toBe(recipe(true, false));
});

test("a release deploys the image it built, not the one a tag names", () => {
  const registry = release("release.REGISTRY", {}) as string;
  const digest = (names: string[]) => release("release.built_digest(json.dumps(data))", names);
  expect(digest([`${registry}@sha256:new`])).toBe("sha256:new");
  expect(digest(["other/image@sha256:x", `${registry}@sha256:new`])).toBe("sha256:new");
  expect(digest([`${registry}@sha256:old`, `${registry}@sha256:new`])).toBeNull();
  expect(digest([])).toBeNull();
});

test("live database bindings must include the target service and port", () => {
  const service = { name: "DATABASE_DOOR", type: "service", service: "db-door" };
  const port = { name: "DB_DOOR", type: "plain_text", text: "5432" };
  expect(release("[release.live_database_tunnel(dict(bindings=b)) for b in data]", [
    [service, port], [service], [port], [{ ...service, service: "other" }, port], [service, { ...port, text: "0" }],
  ])).toEqual([true, false, false, false, false]);
});

test("release admission waits for the image and refuses partial route verification", () => {
  const rollout = { id: "r", status: "completed", target_configuration: { image: "current" } };
  const bindings = [
    { name: "DATABASE_DOOR", type: "service", service: "db-door" },
    { name: "DB_DOOR", type: "plain_text", text: "5432" },
  ];
  const good = {
    runtime: { ready: true, revision: "new" }, anonymous_worker_has_no_application_access: true,
    original_browser_notification_identity_preserved: true,
    routes: Object.fromEntries(Array.from({ length: 7 }, (_, i) => [String(i), 200])),
  };
  const waiting = { ...rollout, status: "progressing" };
  expect(release("release.active_rollout(data)", [{ status: "reverted" }, rollout])).toEqual(rollout);
  expect(release("release.active_rollout(data)", [waiting, rollout])).toEqual(waiting);
  const program = `
import json, sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
from release_image import verify_release
for history, settings, proofs in json.load(sys.stdin):
    waits = []
    try:
        result = verify_release(lambda: history.pop(0), lambda: settings, lambda: proofs.pop(0),
                                "current", "new", waits.append)
        print(result["ok"], waits)
    except (RuntimeError, ValueError) as e:
        print(str(e))
`;
  const run = Bun.spawnSync(["python3", "-c", program, join(import.meta.dir, "../scripts")], {
    stdin: Buffer.from(JSON.stringify([
      [[waiting, rollout], { bindings }, [{ error: "not yet" }, good]],
      [[rollout], { bindings }, [good, good, good].map(item => ({ ...item, routes: { "/": 200 } }))],
      [[{ ...rollout, target_configuration: { image: "other" } }], { bindings }, []],
      [[rollout], { bindings: [] }, []],
    ])),
  });
  expect(run.exitCode).toBe(0);
  expect(run.stdout.toString().trim().split("\n")).toEqual([
    "True [10, 10]", expect.stringContaining("admission failed"), expect.stringContaining("unexpected rollout"),
    expect.stringContaining("tunnel"),
  ]);
});

test("a stale image or missing tunnel stops a release even if the source pin matches", () => {
  const image = "registry/demo@sha256:" + "1".repeat(64);
  const config = {
    containers: [{ class_name: "SpendwatchRuntime", image }],
    vars: { DB_DOOR: "5432" },
    services: [{ binding: "DATABASE_DOOR", service: "db-door" }],
  };
  const rollout = { status: "completed", target_configuration: { image } };
  const program = `
import importlib.util, json, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("release", sys.argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
for config, rollout, entry in json.load(sys.stdin):
    try:
        release.validate_runtime_base(config, rollout, "registry/demo")
        release.require_database_entrypoint({"Entrypoint": entry})
        print("accepted")
    except ValueError as e:
        print(str(e))
`;
  const entry = ["db-door", "root", "/opt/runtime"];
  const run = Bun.spawnSync(["python3", "-c", program, SCRIPT], { stdin: Buffer.from(JSON.stringify([
    [config, rollout, entry],
    [config, { ...rollout, target_configuration: { image: image + "-older" } }, entry],
    [config, { ...rollout, status: "progressing" }, entry],
    [{ ...config, vars: {} }, rollout, entry],
    [{ ...config, services: [] }, rollout, entry],
    [config, rollout, ["/opt/runtime"]],
  ])) });
  expect(run.exitCode).toBe(0);
  expect(run.stdout.toString().trim().split("\n")).toEqual([
    "accepted", expect.stringContaining("rollout"), expect.stringContaining("rollout"),
    expect.stringContaining("tunnel"), expect.stringContaining("tunnel"), expect.stringContaining("tunnel"),
  ]);
});
