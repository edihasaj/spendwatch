// The farm router's live capacity read, and the rules that decide where its bearer token may go.
//
// The token is sent only when the URL is https (TLS checks the certificate against the host name), or when it is
// plain http and every address the name resolves to is loopback or Tailscale (100.64.0.0/10, fd7a:115c:a1e0::/48).
// The name is resolved once. The request then goes to a checked address, with the URL's own Host header and TLS name,
// so a later DNS answer cannot move it. Redirects are never followed. A refusal sends no request; no message carries the
// token or the address.
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from "node:https";
import { isIP } from "node:net";

export interface FarmTarget {
  url: URL;
  /** One address the name resolved to, already checked. */
  address: string;
  token: string;
  signal: AbortSignal;
}

export interface FarmSent { status: number; body: string }

export interface FarmDeps {
  lookup?: (hostname: string) => Promise<Array<{ address: string }>>;
  send?: (target: FarmTarget) => Promise<FarmSent>;
}

/**
 * `reading`: the parsed body of a 2xx reply. `refused`: a rule stopped the read (with the reason, which never holds the
 * token or the address). `failed`: a connection, status or JSON failure, so the farm figures are simply absent.
 */
export type FarmFetch =
  | { kind: "reading"; body: unknown }
  | { kind: "refused"; reason: string }
  | { kind: "failed" };

const MAX_REPLY_BYTES = 64 * 1024;

/** True for 127.0.0.0/8, ::1, the Tailscale IPv4 range 100.64.0.0/10 and the Tailscale IPv6 range fd7a:115c:a1e0::/48. */
export function isLoopbackOrTailnetAddress(address: string): boolean {
  const v4 = ipv4Octets(address);
  if (v4) return isLoopbackOrTailnetV4(v4);
  const words = ipv6Words(address);
  if (!words) return false;
  // An IPv4-mapped address (::ffff:a.b.c.d) is judged as the IPv4 address it carries.
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) {
    return isLoopbackOrTailnetV4([words[6] >> 8, words[6] & 0xff, words[7] >> 8, words[7] & 0xff]);
  }
  const loopback = words.slice(0, 7).every((word) => word === 0) && words[7] === 1;
  const tailnet = words[0] === 0xfd7a && words[1] === 0x115c && words[2] === 0xa1e0;
  return loopback || tailnet;
}

function isLoopbackOrTailnetV4(octets: number[]): boolean {
  const [first, second] = octets;
  return first === 127 || (first === 100 && second !== undefined && second >= 64 && second <= 127);
}

/** Dotted IPv4 with plain decimal octets only: a leading zero could be read as octal by the resolver, so it is refused. */
function ipv4Octets(address: string): number[] | undefined {
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const value = Number(part);
    if (value > 255) return undefined;
    octets.push(value);
  }
  return octets;
}

/** The eight 16-bit words of an IPv6 address (with `::` and an embedded dotted IPv4 tail), or undefined. */
function ipv6Words(address: string): number[] | undefined {
  let text = address.toLowerCase();
  const tail = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const octets = ipv4Octets(tail[2] ?? "");
    if (!octets) return undefined;
    text = `${tail[1]}${((octets[0] ?? 0) << 8 | (octets[1] ?? 0)).toString(16)}:${((octets[2] ?? 0) << 8 | (octets[3] ?? 0)).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const gap = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (gap < 0 || (halves.length === 1 && head.length !== 8)) return undefined;
  const parts = [...head, ...Array<string>(gap).fill("0"), ...rest];
  if (parts.length !== 8 || !parts.every((part) => /^[0-9a-f]{1,4}$/.test(part))) return undefined;
  return parts.map((part) => Number.parseInt(part, 16));
}

function parseFarmUrl(raw: string): URL | string {
  let url: URL;
  try { url = new URL(raw); } catch { return "SPENDWATCH_FARM_CAPACITY_URL is not a valid URL"; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "SPENDWATCH_FARM_CAPACITY_URL must be an http or https URL";
  if (!url.hostname) return "SPENDWATCH_FARM_CAPACITY_URL names no host";
  if (url.username || url.password) return "SPENDWATCH_FARM_CAPACITY_URL must not carry credentials";
  return url;
}

const bareHost = (url: URL): string => url.hostname.replace(/^\[(.*)\]$/, "$1");

async function defaultLookup(hostname: string): Promise<Array<{ address: string }>> {
  return dnsLookup(hostname, { all: true, verbatim: true });
}

/** One GET to `address`, with the URL's Host header and, for https, its name for the certificate check. */
function defaultSend(target: FarmTarget): Promise<FarmSent> {
  const { url, address, token, signal } = target;
  const secure = url.protocol === "https:";
  const options: HttpsRequestOptions = {
    host: address,
    port: Number(url.port) || (secure ? 443 : 80),
    path: `${url.pathname}${url.search}`,
    method: "GET",
    headers: { Host: url.host, Accept: "application/json", Authorization: `Bearer ${token}` },
    signal,
    ...(secure ? { servername: bareHost(url) } : {}),
  };
  return new Promise<FarmSent>((resolve, reject) => {
    const onReply = (response: IncomingMessage) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_REPLY_BYTES) {
          reject(new Error("reply too large"));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    };
    const request: ClientRequest = secure ? httpsRequest(options, onReply) : httpRequest(options, onReply);
    request.on("error", reject);
    request.end();
  });
}

/**
 * Reads the farm router once. The whole read, every attempt included, stays within `timeoutMs`. The token is used
 * only as the rules above allow; a refusal returns before any connection is made.
 */
export async function fetchFarmCapacity(rawUrl: string, token: string, timeoutMs: number, deps: FarmDeps = {}): Promise<FarmFetch> {
  const parsed = parseFarmUrl(rawUrl);
  if (typeof parsed === "string") return { kind: "refused", reason: parsed };
  const url = parsed;
  const signal = AbortSignal.timeout(timeoutMs);

  // Resolved once. A literal IP is its own answer and needs no lookup.
  const hostname = bareHost(url);
  let answers: string[];
  try {
    answers = isIP(hostname) ? [hostname] : (await (deps.lookup ?? defaultLookup)(hostname)).map((entry) => entry.address);
  } catch {
    return { kind: "failed" };
  }
  if (answers.length === 0) return { kind: "failed" };

  // Plain http sends the token unencrypted, so every answer must be a private path, not just the first.
  if (url.protocol === "http:" && !answers.every(isLoopbackOrTailnetAddress)) {
    return {
      kind: "refused",
      reason: "plain http is used only for a loopback or Tailscale address, and the name resolves elsewhere; no request was sent",
    };
  }

  for (const address of answers) {
    if (signal.aborted) break;
    let sent: FarmSent;
    try {
      sent = await (deps.send ?? defaultSend)({ url, address, token, signal });
    } catch {
      continue; // this checked address did not connect in time; the next checked address is the only other option
    }
    if (sent.status >= 300 && sent.status < 400) {
      return { kind: "refused", reason: "the farm router answered with a redirect, which is not followed" };
    }
    if (sent.status < 200 || sent.status >= 300) return { kind: "failed" };
    try {
      return { kind: "reading", body: JSON.parse(sent.body) };
    } catch {
      return { kind: "failed" };
    }
  }
  return { kind: "failed" };
}
