import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { Aggregator } from "../src/aggregate";
import { IncrementalReader } from "../src/scan";
import { humanProject, projectFromCwd } from "../src/projects";
import { parseLine, commandPath } from "../src/parse";
import { newCodexCtx, parseCodexLine } from "../src/codex";
import type { SourceFile } from "../src/sources";
import { tempDir } from "./tmp";

const SESS = "11111111-1111-1111-1111-111111111111";
const TS = "2026-06-10T10:00:00.000Z";

function claudeFile(path: string, account = "default"): SourceFile {
  return { path, project: "demo", source: "claude", account, parse: (l) => parseLine(l), ctx: null };
}

function entries(): string[] {
  const toolId = "toolu_test1";
  return [
    JSON.stringify({ type: "user", promptId: "p1", promptSource: "typed", sessionId: SESS, timestamp: TS, message: { role: "user", content: "fix the build" } }),
    JSON.stringify({
      type: "assistant", requestId: "req1", sessionId: SESS, timestamp: TS,
      message: {
        model: "claude-opus-4-8",
        usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 10000, cache_creation_input_tokens: 2000, cache_creation: { ephemeral_5m_input_tokens: 2000, ephemeral_1h_input_tokens: 0 } },
        content: [{ type: "tool_use", id: toolId, name: "Bash", input: { command: "make" } }],
      },
    }),
    JSON.stringify({ type: "user", sessionId: SESS, timestamp: TS, message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: "x".repeat(4000) }] } }),
    JSON.stringify({
      type: "assistant", requestId: "req2", sessionId: SESS, timestamp: TS,
      message: { model: "claude-opus-4-8", usage: { input_tokens: 500, output_tokens: 200, cache_read_input_tokens: 12000, cache_creation_input_tokens: 0 }, content: [{ type: "text", text: "done" }] },
    }),
  ];
}

function makeFixture(): { file: string } {
  const root = tempDir("spendwatch-");
  const file = join(root, `${SESS}.jsonl`);
  writeFileSync(file, entries().join("\n") + "\n");
  return { file };
}

describe("claude aggregate from fixture", () => {
  test("sources that never emit observed events count the calls they folded", () => {
    const { file } = makeFixture();
    const agg = new Aggregator();
    new IncrementalReader(agg).poll(claudeFile(file));
    // Claude has no repeated-event noise to see through, so observed calls are its billed ones: an archive of
    // a Claude-only month would otherwise freeze at zero observed calls.
    expect(agg.report()).toMatchObject({ apiCalls: 2, observedCalls: 2 });
  });

  test("exact costs, tool ctx cost, prompt attribution", () => {
    const { file } = makeFixture();
    const agg = new Aggregator();
    const reader = new IncrementalReader(agg);
    reader.poll(claudeFile(file));
    const r = agg.report();

    // req1 (opus): 1000*5 + 500*25 + 10000*0.5 + 2000*6.25 = 35000 µ$
    // req2: 500*5 + 200*25 + 12000*0.5 = 13500 µ$  → total $0.0485
    expect(r.totalCost).toBeCloseTo(0.0485, 6);
    expect(r.totalTokens).toBe(26_200);
    expect(r.apiCalls).toBe(2);
    expect(r.source).toBe("claude");

    const bash = r.tools.find((t) => t.name === "Bash")!;
    expect(bash.calls).toBe(1);
    expect(bash.resultTok).toBe(1000);
    expect(bash.ctxCost).toBeCloseTo(0.00675, 6); // 1000 tok * $5/M * (1.25 + 0.1*1)

    expect(r.bash[0].name).toBe("make");
    // drill-down: the Bash tool row carries the actual command invocation
    const bashSamples = bash.samples ?? [];
    expect(bashSamples.some((s) => s.detail === "make" && s.resultTok === 1000)).toBe(true);

    const p = r.prompts[0];
    expect(p.text).toBe("fix the build");
    expect(p.cost).toBeCloseTo(0.0485, 6);
    expect(p.toolCalls).toBe(1);
  });

  test("multi-account: tagged roots sum per agent but break out by account", () => {
    const { file: f1 } = makeFixture();
    const { file: f2 } = makeFixture();
    const agg = new Aggregator();
    const reader = new IncrementalReader(agg);
    reader.poll(claudeFile(f1, "work-co@example.com"));
    reader.poll(claudeFile(f2, "personal-me@example.com"));
    const r = agg.report();
    // summed per agent
    expect(r.totalCost).toBeCloseTo(0.0485 * 2, 6);
    // broken out per account, each = one fixture
    expect(r.accounts.length).toBe(2);
    const byName = Object.fromEntries(r.accounts.map((a) => [a.account, a]));
    expect(byName["work-co@example.com"].cost).toBeCloseTo(0.0485, 6);
    expect(byName["work-co@example.com"].tokens).toBe(26_200);
    expect(byName["personal-me@example.com"].cost).toBeCloseTo(0.0485, 6);
    expect(byName["work-co@example.com"].calls).toBe(2);
  });

  test("incremental poll picks up appended bytes (watch path)", () => {
    const { file } = makeFixture();
    const agg = new Aggregator();
    const reader = new IncrementalReader(agg);
    const f = claudeFile(file);
    reader.poll(f);
    expect(agg.report().apiCalls).toBe(2);
    appendFileSync(
      file,
      JSON.stringify({ type: "assistant", requestId: "req3", sessionId: SESS, timestamp: TS, message: { model: "claude-sonnet-4-6", usage: { input_tokens: 100, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, content: [] } }) + "\n",
    );
    expect(reader.poll(f)).toBeGreaterThan(0);
    const r = agg.report();
    expect(r.apiCalls).toBe(3);
    expect(r.totalCost).toBeCloseTo(0.0485 + 0.0018, 6); // + sonnet 100*3+100*15
  });
});

describe("codex aggregate from fixture", () => {
  function codexEntries(): string[] {
    return [
      JSON.stringify({ type: "session_meta", timestamp: TS, payload: { id: "cx1", cwd: "/Users/developer/Projects/sample-app", model: "gpt-5.5", model_provider: "openai" } }),
      JSON.stringify({ type: "turn_context", timestamp: TS, payload: { model: "gpt-5.5", cwd: "/Users/developer/Projects/sample-app" } }),
      JSON.stringify({ type: "event_msg", timestamp: TS, payload: { type: "user_message", message: "deploy the worker" } }),
      JSON.stringify({ type: "response_item", timestamp: TS, payload: { type: "function_call", name: "exec_command", call_id: "call_a", arguments: JSON.stringify({ cmd: "git push origin main" }) } }),
      JSON.stringify({ type: "response_item", timestamp: TS, payload: { type: "function_call_output", call_id: "call_a", output: "y".repeat(2000) } }),
      JSON.stringify({ type: "event_msg", timestamp: TS, payload: { type: "token_count", info: { last_token_usage: { input_tokens: 10000, cached_input_tokens: 4000, output_tokens: 800, reasoning_output_tokens: 200, total_tokens: 10800 } } } }),
      JSON.stringify({ type: "response_item", timestamp: TS, payload: { type: "function_call", name: "exec_command", call_id: "call_b", arguments: JSON.stringify({ cmd: "ssh studio tailscale status" }) } }),
      JSON.stringify({ type: "response_item", timestamp: TS, payload: { type: "function_call_output", call_id: "call_b", output: "z".repeat(1000) } }),
      JSON.stringify({ type: "event_msg", timestamp: TS, payload: { type: "token_count", info: { last_token_usage: { input_tokens: 5000, cached_input_tokens: 1000, output_tokens: 300, total_tokens: 5300 } } } }),
    ];
  }

  test("token usage, deep command, project from cwd", () => {
    const root = tempDir("spendwatch-cx-");
    const file = join(root, "rollout-x.jsonl");
    writeFileSync(file, codexEntries().join("\n") + "\n");
    const agg = new Aggregator();
    const reader = new IncrementalReader(agg);
    reader.poll({ path: file, project: "?", source: "codex", account: "dev-x@example.com", parse: parseCodexLine, ctx: newCodexCtx() });
    const r = agg.report();

    expect(r.source).toBe("codex");
    expect(r.apiCalls).toBe(2);
    // gpt-5.5 $5/$30, cached input $0.50:
    // call1: (10000-4000)*5 + 800*30 + 4000*0.5 = 30000+24000+2000 = 56000 µ$
    // call2: (5000-1000)*5 + 300*30 + 1000*0.5 = 20000+9000+500 = 29500 µ$
    expect(r.totalCost).toBeCloseTo((56000 + 29500) / 1e6, 6);
    expect(r.totalTokens).toBe(16_100);
    expect(r.projects[0].project).toBe("sample-app");
    expect(r.models[0].model).toBe("gpt-5.5");

    const deepNames = r.deep.map((d) => d.name);
    expect(deepNames).toContain("git push");
    expect(deepNames).toContain("ssh tailscale"); // ssh remote command surfaced
    expect(r.tools.find((t) => t.name === "exec_command")!.calls).toBe(2);
  });
});

describe("friction + automate targets", () => {
  test("error rate and exit-127 surface in targets", () => {
    const root = tempDir("spendwatch-fr-");
    const file = join(root, `${SESS}.jsonl`);
    const lines: string[] = [];
    const push = (cmd: string, id: string, isErr: boolean) => {
      lines.push(JSON.stringify({ type: "assistant", requestId: "r" + id, sessionId: SESS, timestamp: TS, message: { model: "claude-opus-4-8", usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, content: [{ type: "tool_use", id, name: "Bash", input: { command: cmd } }] } }));
      lines.push(JSON.stringify({ type: "user", sessionId: SESS, timestamp: TS, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "x".repeat(800), is_error: isErr }] } }));
    };
    // git diff: frequent + costly, no errors
    for (let i = 0; i < 5; i++) push("git diff HEAD~1", "g" + i, false);
    // flaky deploy: fails most of the time
    for (let i = 0; i < 4; i++) push("kubectl rollout status x", "k" + i, i < 3);
    writeFileSync(file, lines.join("\n") + "\n");

    const agg = new Aggregator();
    new IncrementalReader(agg).poll(claudeFile(file));
    const r = agg.report();

    const gitDiff = r.deep.find((d) => d.name === "git diff")!;
    expect(gitDiff.errCalls).toBe(0);
    const kube = r.deep.find((d) => d.name === "kubectl rollout")!;
    expect(kube.errCalls).toBe(3);
    expect(kube.resultCalls).toBe(4);

    // targets list includes both, and the flaky one is flagged
    const tNames = r.targets.map((t) => t.command);
    expect(tNames).toContain("git diff");
    const kt = r.targets.find((t) => t.command === "kubectl rollout")!;
    expect(kt.errPct).toBeCloseTo(0.75, 2);
    expect(kt.reason).toMatch(/flaky|fails/);
  });
});

describe("command path", () => {
  test("deep breakdown for common shells", () => {
    expect(commandPath("git push origin main")).toEqual({ head: "git", deep: "git push" });
    expect(commandPath("cd /x && az vm create -n foo")).toEqual({ head: "az", deep: "az vm" });
    expect(commandPath("docker compose up -d")).toEqual({ head: "docker", deep: "docker compose" });
    expect(commandPath("ssh -o RequestTTY=no studio tailscale status")).toEqual({ head: "ssh", deep: "ssh tailscale" });
    expect(commandPath("node build.js")).toEqual({ head: "node", deep: "node" }); // file arg → no sub
    expect(commandPath("ENV=1 sudo systemctl restart x")).toEqual({ head: "systemctl", deep: "systemctl restart" });
  });
});

describe("project naming", () => {
  test("claude + codex", () => {
    expect(humanProject("-Users-developer-Projects-sample-app")).toBe("sample-app");
    expect(humanProject("-Users-developer-Projects")).toBe("~/Projects");
    expect(projectFromCwd("/Users/developer/Projects/sample-app")).toBe("sample-app");
  });
});

describe("sqlite snapshot", () => {
  test("writes a run with agent/tool/sample rows that round-trip", async () => {
    const { writeSnapshot } = await import("../src/db");
    const { Database } = await import("bun:sqlite");
    const { file } = makeFixture();
    const agg = new Aggregator();
    new IncrementalReader(agg).poll(claudeFile(file, "work-co@example.com"));
    const report = agg.report();

    const dbPath = join(tempDir("spendwatch-db-"), "s.db");
    const { runId, rows } = writeSnapshot(dbPath, [report], { generatedAt: 1_700_000_000_000, days: 30 });
    expect(runId).toBe(1);
    expect(rows).toBeGreaterThan(0);

    const db = new Database(dbPath);
    const run = db.query("SELECT day_span, total_cost FROM runs WHERE id=?").get(runId) as any;
    expect(run.day_span).toBe(30);
    expect(run.total_cost).toBeCloseTo(0.0485, 6);
    const acct = db.query("SELECT account, cost FROM agent_account WHERE run_id=?").get(runId) as any;
    expect(acct.account).toBe("work-co@example.com");
    const sample = db.query("SELECT detail FROM samples WHERE scope='tool' AND key='Bash'").get() as any;
    expect(sample.detail).toBe("make");

    // a second run appends, doesn't overwrite
    const second = writeSnapshot(dbPath, [report], { generatedAt: 1_700_000_100_000, days: 7 });
    expect(second.runId).toBe(2);
    expect((db.query("SELECT COUNT(*) c FROM runs").get() as any).c).toBe(2);
    db.close();
  });
});

describe("forked Claude sessions", () => {
  const call = (session: string, requestId: string, output: number, forkedFrom?: string) => JSON.stringify({
    type: "assistant", requestId, sessionId: session, timestamp: TS, ...(forkedFrom ? { forkedFrom: { sessionId: forkedFrom, messageUuid: "m" } } : {}),
    message: { id: `msg_${requestId}`, model: "claude-opus-4-8", usage: { input_tokens: 0, output_tokens: output }, content: [{ type: "tool_use", id: `toolu_${requestId}`, name: "Bash", input: { command: "make" } }] },
  });
  const read = (files: Record<string, string[]>) => {
    const agg = new Aggregator();
    for (const [name, lines] of Object.entries(files)) {
      const fold = agg.stream(name, "demo", "claude", `${name}@example.com`);
      for (const line of lines) for (const event of parseLine(line)) fold(event);
    }
    return agg.report();
  };
  const original = [call("original", "req_1", 100), call("original", "req_2", 10)];
  const fork = (name: string, own: string) => [call(name, "req_1", 100, "original"), call(name, "req_2", 10, "original"), call(name, own, 1)];

  test("count a copied call once, in the session that made it", () => {
    const report = read({ b: fork("b", "req_3"), a: original, c: fork("c", "req_4") });
    expect([report.apiCalls, report.totalTokens, report.sessions]).toEqual([4, 112, 3]);
    expect(Object.fromEntries(report.accounts.map((row) => [row.account, row.tokens]))).toEqual({ "a@example.com": 110, "b@example.com": 1, "c@example.com": 1 });
    expect(report.tools.find((row) => row.name === "Bash")!.calls).toBe(4);
    // The archive keeps the read that observed the most calls, and a copy must not make a thinner read look fuller.
    expect(report.observedCalls).toBe(4);
  });

  test("keep a copied call when the session that made it is gone", () => {
    const report = read({ b: fork("b", "req_3"), c: fork("c", "req_4") });
    expect([report.apiCalls, report.totalTokens]).toEqual([4, 112]);
  });

  test("count the fullest of the copies that are left", () => {
    const cut = [call("b", "req_1", 5, "original")];
    expect(read({ b: cut, c: fork("c", "req_4") }).totalTokens).toBe(111);
    expect(read({ c: fork("c", "req_4"), b: cut }).totalTokens).toBe(111);
  });
});
