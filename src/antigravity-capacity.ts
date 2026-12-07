// Read the subscription's actual five-hour and weekly buckets through the official Antigravity CLI.
import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { antigravityDirectory, readAntigravitySignIn, type GeminiAccount } from "./gemini-credential";
import { GeminiReadError } from "./gemini-read-error";
import { geminiQuotaFromAntigravityUsage, type GeminiQuota } from "./gemini-quota";

const USAGE_TIMEOUT_MS = 30_000;
const OUTPUT_LIMIT = 256 * 1024;

export interface AntigravityReadOptions {
  /** Test-only path to the agy executable. */
  antigravityCommand?: string;
  /** Test-only seams for the account metadata request. */
  codeAssistBaseUrl?: string;
  fetch?: typeof fetch;
}

function executable(path: string): boolean {
  try { accessSync(path, constants.X_OK); return true; } catch { return false; }
}

/** Prefer the active managed runtime when present, then look for a standalone CLI. */
export function findAntigravityCommand(path = process.env.PATH ?? "", home = homedir()): string | undefined {
  const root = join(home, ".t3", "tools", "antigravity-acp", `${process.platform}-${process.arch}`);
  try {
    const { releaseId } = JSON.parse(readFileSync(join(root, "active.json"), "utf8"));
    if (typeof releaseId === "string" && /^[0-9a-f]{64}$/.test(releaseId)) {
      const command = join(root, "versions", releaseId, process.platform === "win32" ? "antigravity.exe" : "antigravity");
      if (executable(command)) return command;
    }
  } catch { /* this host has no active T3-managed Antigravity runtime */ }
  const candidates = [
    ...path.split(delimiter).filter(Boolean).map((directory) => join(directory, "agy")),
    "/opt/homebrew/bin/agy", join(home, ".local", "bin", "agy"),
  ];
  return candidates.find(executable);
}

async function runUsage(command: string, scratch: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = {
    HOME: scratch, USERPROFILE: scratch, TMPDIR: join(scratch, "tmp"),
    PATH: process.env.PATH || "/usr/bin:/bin", SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
    AGY_ACP_FORCE_FILE_STORAGE: "1", AGY_CLI_DISABLE_AUTO_UPDATE: "true", DO_NOT_TRACK: "1",
  };
  for (const name of ["USER", "LOGNAME", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  if (process.platform === "darwin" && !env.SSL_CERT_FILE && !env.SSL_CERT_DIR) {
    env.SSL_CERT_FILE = "/etc/ssl/cert.pem";
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, ["usage", "--json"], { cwd: scratch, env, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), USAGE_TIMEOUT_MS);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      stdout += text;
      if (stdout.length > OUTPUT_LIMIT) child.kill("SIGKILL");
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      if (stderr.length < OUTPUT_LIMIT) stderr += text.slice(0, OUTPUT_LIMIT - stderr.length);
    });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); resolve({code, stdout, stderr}); });
  });
}

/** The usage command does not include the billing tier. Use its refreshed grant
 * for the same Antigravity account metadata lookup as the previous collector.
 * This is best effort: metadata downtime must not erase valid quota readings.
 */
async function readTier(path: string, options: AntigravityReadOptions): Promise<string | undefined> {
  try {
    const token = JSON.parse(readFileSync(path, "utf8"))?.token?.access_token;
    if (typeof token !== "string" || !token) return undefined;
    const base = (options.codeAssistBaseUrl ?? "https://cloudcode-pa.googleapis.com").replace(/\/+$/, "");
    const response = await (options.fetch ?? fetch)(`${base}/v1internal:loadCodeAssist`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json",
        "User-Agent": `antigravity/spendwatch (${process.platform}; ${process.arch})` },
      body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY", platform: "PLATFORM_UNSPECIFIED", pluginType: "GEMINI" } }),
      redirect: "error", signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return undefined;
    const data = await response.json() as { paidTier?: { name?: unknown }; currentTier?: { name?: unknown } };
    for (const tier of [data?.paidTier, data?.currentTier]) {
      const name = tier?.name;
      if (typeof name === "string" && name.trim() && name.length <= 80) return name.trim();
    }
  } catch { /* quota remains usable; do not expose request errors or credentials */ }
  return undefined;
}

/** Let agy use and refresh an isolated copy of this account's sign-in. */
export async function readAntigravityQuota(
  account: GeminiAccount,
  now: number,
  options: AntigravityReadOptions = {},
): Promise<{ quota: GeminiQuota; tier?: string }> {
  const command = options.antigravityCommand ?? findAntigravityCommand();
  if (!command) throw new GeminiReadError(503, account.email);
  const signIn = readAntigravitySignIn(account.home);
  if (!signIn) throw new GeminiReadError(401, account.email);
  const scratch = mkdtempSync("/tmp/spendwatch-agy-");
  try {
    const directory = antigravityDirectory(scratch);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    mkdirSync(join(scratch, "tmp"), { mode: 0o700 });
    writeFileSync(join(directory, "antigravity-oauth-token"), signIn, { mode: 0o600, flag: "wx" });
    writeFileSync(join(directory, "settings.json"), JSON.stringify({ enableTelemetry: false, useG1Credits: false }), { mode: 0o600, flag: "wx" });
    const { code, stdout, stderr } = await runUsage(command, scratch);
    if (code !== 0) {
      const status = /please sign in|invalid_grant/i.test(stderr) ? 401 : /429|resource.exhausted/i.test(stderr) ? 429 : 503;
      throw new GeminiReadError(status, account.email);
    }
    let output: unknown;
    try { output = JSON.parse(stdout); } catch { throw new GeminiReadError(502, account.email); }
    const quota = geminiQuotaFromAntigravityUsage(output, now);
    if (!quota) throw new GeminiReadError(502, account.email);
    return { quota, tier: await readTier(join(directory, "antigravity-oauth-token"), options) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
