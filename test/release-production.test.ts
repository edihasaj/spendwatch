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

test("only a pull error of the released image stops a release", () => {
  const app = (image: string, type: string) => ({
    health: { errors: [{ event: { name: "ImagePullError", message: "no room", details: { image, type } } }] },
  });
  const error = (value: unknown) => release('release.image_start_error(data, "sha256:new")', value);
  expect(error(app("registry/x@sha256:new", "ImagePullRequestedDiskSizeToSmall"))).toEqual(["no room", true]);
  expect(error(app("registry/x@sha256:new", "Other"))).toEqual(["no room", false]);
  expect(error(app("registry/x@sha256:old", "ImagePullRequestedDiskSizeToSmall"))).toBeNull();
  expect(error({ health: { errors: [] } })).toBeNull();
  expect(error({})).toBeNull();
});
