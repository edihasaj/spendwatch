// The wire side of `spendwatch antigravity-login`: the JSON-RPC lines `agy acp` speaks, the sign-in URL agy asks
// `open` to show, the callback a user pastes back, and the keychain value that carries the new sign-in.
//
// Every rule here is a pure check or a small reader, so it can be tested without a real agy. Nothing in this file
// logs or returns a token; a pasted callback is validated and then only ever sent to agy's own loopback listener.
import { createInterface } from "node:readline";
import { isAccountEmail } from "./gemini-credential";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);
const KEYRING_PREFIX = "go-keyring-base64:";

export interface RpcMessage {
  jsonrpc?: string;
  id?: number;
  result?: unknown;
  error?: unknown;
}

/** Replies from agy, matched to the request id they answer. A reply that arrives early is kept until asked for. */
export class RpcReplies {
  private readonly waiting = new Map<number, (message: RpcMessage) => void>();
  private readonly early = new Map<number, RpcMessage>();
  private readonly lines;

  constructor(stdout: NodeJS.ReadableStream) {
    this.lines = createInterface({ input: stdout, crlfDelay: Infinity });
    this.lines.on("line", (line) => this.accept(line));
  }

  private accept(line: string): void {
    let message: RpcMessage;
    try {
      message = JSON.parse(line) as RpcMessage;
    } catch {
      return;
    }
    if (typeof message?.id !== "number") return;
    const waiter = this.waiting.get(message.id);
    if (waiter) {
      this.waiting.delete(message.id);
      waiter(message);
    } else {
      this.early.set(message.id, message);
    }
  }

  reply(id: number): Promise<RpcMessage> {
    const kept = this.early.get(id);
    if (kept) {
      this.early.delete(id);
      return Promise.resolve(kept);
    }
    return new Promise((resolve) => this.waiting.set(id, resolve));
  }

  close(): void {
    this.lines.close();
  }
}

/** One newline-terminated JSON-RPC 2.0 request. */
export function rpcLine(message: Record<string, unknown>): string {
  return `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;
}

/** Where agy will receive the browser's callback, and the state that must come back with it. */
export interface SignInRedirect {
  port: number;
  path: string;
  state?: string;
}

export interface SignInStart {
  url: string;
  redirect: SignInRedirect;
}

/**
 * The sign-in URL agy hands to `open`, read for its loopback `redirect_uri`. Anything that is not an https sign-in
 * URL with a loopback redirect is not a start of this flow and is ignored.
 */
export function signInStartFrom(url: string): SignInStart | undefined {
  let parsed: URL;
  let redirect: URL;
  try {
    parsed = new URL(url);
    redirect = new URL(parsed.searchParams.get("redirect_uri") ?? "");
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  if (redirect.protocol !== "http:" || !LOOPBACK_HOSTS.has(redirect.hostname)) return undefined;
  return {
    url,
    redirect: {
      port: Number(redirect.port || 80),
      path: redirect.pathname,
      state: parsed.searchParams.get("state") ?? undefined,
    },
  };
}

/**
 * Whether a pasted line is the callback of this sign-in: a loopback `http` URL on the port and path agy named, carrying
 * the sign-in's own `state` when it had one, and a nonblank authorization `code` or `error`. Anything else is refused,
 * so the line is never sent to a host this flow did not start.
 */
export function isSignInCallback(candidate: string, redirect: SignInRedirect): boolean {
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) return false;
  if (url.username || url.password) return false;
  if (Number(url.port || 80) !== redirect.port || url.pathname !== redirect.path) return false;
  const code = url.searchParams.get("code")?.trim();
  const error = url.searchParams.get("error")?.trim();
  if (!code && !error) return false;
  return redirect.state === undefined || url.searchParams.get("state") === redirect.state;
}

/** The keychain stores the token JSON, sometimes base64-wrapped by the keyring library; this returns the JSON text. */
export function decodeKeyringValue(text: string): string {
  return text.startsWith(KEYRING_PREFIX) ? Buffer.from(text.slice(KEYRING_PREFIX.length), "base64").toString("utf8") : text;
}

/**
 * The account a sign-in JSON names, when it carries an access token at all. The token value itself is checked for
 * presence only and is never returned.
 */
export function signInAccount(text: string): string | undefined {
  let stored: { token?: { access_token?: unknown }; id_token_email?: unknown } | null;
  try {
    stored = JSON.parse(text);
  } catch {
    return undefined;
  }
  const accessToken = stored?.token?.access_token;
  if (typeof accessToken !== "string" || !accessToken) return undefined;
  const email = stored?.id_token_email;
  return typeof email === "string" && isAccountEmail(email) ? email : undefined;
}
