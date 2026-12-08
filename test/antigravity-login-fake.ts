// A stand-in for `agy acp` for the login tests. It speaks the same newline-delimited JSON-RPC, opens its sign-in URL
// through the stand-in `open` that the flow puts first on PATH (so the real capture path is exercised), and stores the
// new token in the disposable home's keychain the way agy does. Every token here is synthetic.
import { execFileSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { delimiter, join } from "node:path";
import { writeFileSync } from "node:fs";
import type { LoginChild, LoginSeams } from "../src/antigravity-login";

export const REDIRECT_PORT = 51234;
export const SIGN_IN_STATE = "state-synthetic-0001";
export const ACCESS_TOKEN = "ACCESS-SYNTHETIC-0001";
export const REFRESH_TOKEN = "REFRESH-SYNTHETIC-0001";

export function signInJson(email: string, access = ACCESS_TOKEN): string {
  return JSON.stringify({
    token: { access_token: access, token_type: "Bearer", refresh_token: REFRESH_TOKEN, expiry: "2099-01-01T00:00:00Z", expires_in: 3599 },
    auth_method: "oauth-personal",
    id_token_email: email,
  });
}

/** The sign-in URL agy would open: a Google URL whose redirect_uri is the loopback listener on REDIRECT_PORT. */
export function signInUrl(): string {
  const redirect = encodeURIComponent(`http://localhost:${REDIRECT_PORT}/auth/callback`);
  return `https://accounts.google.com/o/oauth2/v2/auth?client_id=synthetic&response_type=code&redirect_uri=${redirect}&state=${SIGN_IN_STATE}`;
}

export interface FakeAgyOptions {
  /** The account agy signs in as. */
  email: string;
  /**
   * direct: completes at once; callback: completes when the callback URL is delivered; silent: never completes;
   * exit: exits after initialize; refuse: answers authenticate with an error.
   */
  mode?: "direct" | "callback" | "silent" | "exit" | "refuse";
  tier?: string;
  /** Store the sign-in in the profile file of the disposable home instead of the keychain. */
  keychainFile?: boolean;
  /** Wrap the keychain value the way the go-keyring library does. */
  keyringBase64?: boolean;
  /** Override the token JSON agy stores (e.g. to simulate a corrupt value). */
  text?: string;
}

export interface FakeChildRecord {
  env: NodeJS.ProcessEnv;
  args: string[];
  signals: string[];
  stdin: string[];
}

export interface FakeAgy {
  seams: LoginSeams;
  children: FakeChildRecord[];
  opened: string[];
  fetched: string[];
  scratches: string[];
}

export function fakeAgy(options: FakeAgyOptions, scratch: () => string): FakeAgy {
  const mode = options.mode ?? "direct";
  const keychain = new Map<string, string>();
  const children: FakeChildRecord[] = [];
  const opened: string[] = [];
  const fetched: string[] = [];
  const scratches: string[] = [];
  let completeNow: (() => void) | undefined;

  const storedText = () => {
    const text = options.text ?? signInJson(options.email);
    return options.keyringBase64 ? `go-keyring-base64:${Buffer.from(text).toString("base64")}` : text;
  };

  const spawn: NonNullable<LoginSeams["spawn"]> = (_command, args, spawnOptions) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const record: FakeChildRecord = { env: spawnOptions.env, args, signals: [], stdin: [] };
    children.push(record);
    let alive = true;
    let exitCode: (value: number | null) => void = () => undefined;
    const exited = new Promise<number | null>((resolve) => { exitCode = resolve; });
    const exit = (code: number | null) => {
      if (!alive) return;
      alive = false;
      stdout.end();
      exitCode(code);
    };
    const reply = (message: Record<string, unknown>) => {
      if (alive) stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    };
    const complete = () => {
      const home = spawnOptions.env.HOME as string;
      if (options.keychainFile) {
        writeFileSync(join(spawnOptions.env.GEMINI_HOME as string, "antigravity-acp", "antigravity-oauth-token"), storedText(), { mode: 0o600 });
      } else {
        keychain.set(home, storedText());
      }
      reply({ id: 2, result: { _meta: { antigravity: { tier: { name: options.tier ?? "Google AI Ultra" } } } } });
    };
    completeNow = complete;
    scratches.push(spawnOptions.env.HOME as string);

    const handle = (message: { id?: number; method?: string }) => {
      if (message.method === "initialize") {
        reply({ id: 1, result: { protocolVersion: 1 } });
        if (mode === "exit") exit(0);
        return;
      }
      if (message.method !== "authenticate") return;
      // agy asks `open` (first on PATH) to show the sign-in URL. The flow's stand-in records it and returns.
      const shimDir = (spawnOptions.env.PATH as string).split(delimiter)[0] as string;
      execFileSync(join(shimDir, "open"), [signInUrl()]);
      if (mode === "refuse") reply({ id: 2, error: { code: -32000, message: "refused" } });
      if (mode === "direct") complete();
    };
    let buffered = "";
    stdin.on("data", (chunk: Buffer | string) => {
      const text = chunk.toString();
      record.stdin.push(text);
      buffered += text;
      let index = buffered.indexOf("\n");
      while (index >= 0) {
        const line = buffered.slice(0, index);
        buffered = buffered.slice(index + 1);
        handle(JSON.parse(line));
        index = buffered.indexOf("\n");
      }
    });
    return {
      stdin,
      stdout,
      kill: (signal) => {
        record.signals.push(signal);
        exit(null);
        return true;
      },
      exited,
    };
  };

  const fakeFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    fetched.push(url);
    if (mode === "callback") completeNow?.();
    return new Response(null, { status: 302 });
  }) as unknown as typeof fetch;

  const seams: LoginSeams = {
    spawn,
    platform: "darwin",
    security: (home, args) => {
      // Only the keychain's creation matters here; the stub's default-keychain calls are no-ops.
      if (args[0] === "create-keychain") writeFileSync(args[args.length - 1] as string, "");
    },
    readKeychain: (home) => keychain.get(home),
    fetch: fakeFetch,
    openUrl: (url) => { opened.push(url); },
    scratch,
  };
  return { seams, children, opened, fetched, scratches };
}

