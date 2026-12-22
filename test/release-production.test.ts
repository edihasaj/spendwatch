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

test("a release deploys the image it built, not the one a tag names", () => {
  const registry = release("release.REGISTRY", {}) as string;
  const digest = (names: string[]) => release("release.built_digest(json.dumps(data))", names);
  expect(digest([`${registry}@sha256:new`])).toBe("sha256:new");
  expect(digest(["other/image@sha256:x", `${registry}@sha256:new`])).toBe("sha256:new");
  expect(digest([`${registry}@sha256:old`, `${registry}@sha256:new`])).toBeNull();
  expect(digest([])).toBeNull();
});
