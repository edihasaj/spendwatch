import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fetchFarmCapacity, isLoopbackOrTailnetAddress, type FarmDeps, type FarmTarget } from "../src/farm-capacity";

const TOKEN = "test-token-not-real";
const PUBLIC = "203.0.113.10"; // TEST-NET-3: routable in theory, never a private path
const TAILNET = "100.100.20.30";
const READING = { models: [{ id: "served-model", max_concurrent_requests: 8 }] };

/**
 * Dependencies whose DNS answers are `addresses` and whose send answers 200 with the reading. Every lookup and every
 * target is recorded, so a test can assert how many lookups ran and what was connected to.
 */
function spy(addresses: string[] = [TAILNET], extra: Partial<FarmDeps> = {}): { deps: FarmDeps; targets: FarmTarget[]; lookups: string[] } {
  const targets: FarmTarget[] = [];
  const lookups: string[] = [];
  const deps: FarmDeps = {
    lookup: async (hostname) => { lookups.push(hostname); return addresses.map((address) => ({ address })); },
    send: async (target) => { targets.push(target); return { status: 200, body: JSON.stringify(READING) }; },
    ...extra,
  };
  return { deps, targets, lookups };
}

const answers = (...addresses: string[]): FarmDeps["lookup"] => async () => addresses.map((address) => ({ address }));

describe("which addresses may carry the farm token", () => {
  test("loopback and Tailscale addresses, IPv4 and IPv6, are allowed", () => {
    for (const address of ["127.0.0.1", "127.255.0.9", "::1", "100.64.0.1", "100.100.20.30", "100.127.255.254",
      "fd7a:115c:a1e0::1", "fd7a:115c:a1e0:ffff::9", "::ffff:100.100.20.30", "::ffff:127.0.0.1"]) {
      expect([address, isLoopbackOrTailnetAddress(address)]).toEqual([address, true]);
    }
  });

  test("public, neighbouring and malformed addresses are refused", () => {
    for (const address of [PUBLIC, "8.8.8.8", "100.63.255.255", "100.128.0.1", "10.0.0.5", "192.168.1.9",
      "fd7a:115c:a1e1::1", "2001:db8::1", "::ffff:203.0.113.10", "::", "0127.0.0.1", "127.0.0.1.1", "localhost",
      "fe80::1%lo0", "127.0.0.256", ""]) {
      expect([address, isLoopbackOrTailnetAddress(address)]).toEqual([address, false]);
    }
  });
});

describe("fetchFarmCapacity", () => {
  test("https sends the token and returns the reading, whatever the address", async () => {
    const { deps, targets, lookups } = spy([PUBLIC]);
    const result = await fetchFarmCapacity("https://farm.example.test:4000/v1/capacity", TOKEN, 5000, deps);
    expect(result).toEqual({ kind: "reading", body: READING });
    expect(lookups).toEqual(["farm.example.test"]);
    expect(targets.map((target) => [target.address, target.token, target.url.protocol])).toEqual([[PUBLIC, TOKEN, "https:"]]);
  });

  test("http to a tailnet address sends the token to that checked address", async () => {
    const { deps, targets } = spy([TAILNET]);
    const result = await fetchFarmCapacity("http://farm.example.test:4000/v1/capacity", TOKEN, 5000, deps);
    expect(result.kind).toBe("reading");
    expect(targets.map((target) => target.address)).toEqual([TAILNET]);
  });

  test("http to loopback, by name or by literal IPv6, is allowed without a lookup for the literal", async () => {
    const byName = spy(["127.0.0.1"]);
    expect((await fetchFarmCapacity("http://farm.example.test:4000/", TOKEN, 5000, byName.deps)).kind).toBe("reading");
    const literal = spy();
    expect((await fetchFarmCapacity("http://[::1]:4000/v1/capacity", TOKEN, 5000, literal.deps)).kind).toBe("reading");
    expect(literal.lookups).toEqual([]);
    expect(literal.targets.map((target) => target.address)).toEqual(["::1"]);
  });

  test("http to a public address is refused before any request", async () => {
    const { deps, targets } = spy([PUBLIC]);
    const result = await fetchFarmCapacity("http://farm.example.test:4000/v1/capacity", TOKEN, 5000, deps);
    expect(result.kind).toBe("refused");
    expect(targets).toEqual([]);
  });

  test("http to a public IP literal is refused without a lookup or a request", async () => {
    const { deps, targets, lookups } = spy();
    const result = await fetchFarmCapacity(`http://${PUBLIC}:4000/v1/capacity`, TOKEN, 5000, deps);
    expect(result.kind).toBe("refused");
    expect([targets, lookups]).toEqual([[], []]);
  });

  test("mixed DNS answers are refused in either order, and no request is made", async () => {
    for (const addresses of [[TAILNET, PUBLIC], [PUBLIC, TAILNET], ["127.0.0.1", "fd7a:115c:a1e1::1"]]) {
      const { deps, targets, lookups } = spy(addresses);
      const result = await fetchFarmCapacity("http://farm.example.test:4000/v1/capacity", TOKEN, 5000, deps);
      expect(result.kind).toBe("refused");
      expect([targets.length, lookups.length]).toEqual([0, 1]);
    }
  });

  test("a refusal reason names neither the token nor the address", async () => {
    const { deps } = spy([PUBLIC]);
    const result = await fetchFarmCapacity("http://farm.example.test:4000/v1/capacity", TOKEN, 5000, deps);
    const reason = result.kind === "refused" ? result.reason : "";
    expect(reason).not.toContain(TOKEN);
    expect(reason).not.toContain(PUBLIC);
    expect(reason).not.toContain("farm.example.test");
  });

  test("a redirect is refused and its target is not requested", async () => {
    const { deps, targets } = spy([TAILNET], { send: async (target) => { targets.push(target); return { status: 302, body: "" }; } });
    const result = await fetchFarmCapacity("http://farm.example.test:4000/v1/capacity", TOKEN, 5000, deps);
    expect(result.kind).toBe("refused");
    expect(targets).toHaveLength(1);
  });

  test("a failed lookup, a non-2xx status or a bad body is a plain failure, not a reading", async () => {
    expect((await fetchFarmCapacity("http://farm.example.test/", TOKEN, 5000, { lookup: async () => { throw new Error("no dns"); } })).kind).toBe("failed");
    expect((await fetchFarmCapacity("http://farm.example.test/", TOKEN, 5000, { lookup: answers("127.0.0.1"), send: async () => ({ status: 503, body: "" }) })).kind).toBe("failed");
    expect((await fetchFarmCapacity("http://farm.example.test/", TOKEN, 5000, { lookup: answers("127.0.0.1"), send: async () => ({ status: 200, body: "{not json" }) })).kind).toBe("failed");
  });

  test("a checked address that does not connect is skipped for the next checked one, never for an unchecked one", async () => {
    const tried: string[] = [];
    const result = await fetchFarmCapacity("http://farm.example.test/", TOKEN, 5000, {
      lookup: answers("100.100.1.1", "100.100.1.2"),
      send: async (target) => {
        tried.push(target.address);
        if (target.address === "100.100.1.1") throw new Error("connection refused");
        return { status: 200, body: JSON.stringify(READING) };
      },
    });
    expect(result.kind).toBe("reading");
    expect(tried).toEqual(["100.100.1.1", "100.100.1.2"]);
  });

  test("an invalid URL, another scheme or embedded credentials are refused before any lookup", async () => {
    for (const url of ["not a url", "ftp://farm.example.test/", "http://user:pass@farm.example.test/"]) {
      const { deps, lookups, targets } = spy();
      const result = await fetchFarmCapacity(url, TOKEN, 5000, deps);
      expect(result.kind).toBe("refused");
      expect([lookups, targets]).toEqual([[], []]);
    }
  });
});

describe("fetchFarmCapacity against a real loopback server", () => {
  const servers: Server[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  /** A server on loopback. The name in the URL is never looked up: the lookup stub points it here. */
  async function serve(handler: Parameters<typeof createServer>[1]): Promise<{ port: number; url: (path: string) => string }> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    return { port, url: (path) => `http://farm.example.test:${port}${path}` };
  }

  test("the request reaches the checked address with the URL's Host header and the bearer token", async () => {
    let seen: { host?: string; auth?: string; path?: string } = {};
    const { url } = await serve((request, response) => {
      seen = { host: request.headers.host, auth: request.headers.authorization, path: request.url };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(READING));
    });
    const result = await fetchFarmCapacity(url("/v1/capacity"), TOKEN, 5000, {
      lookup: answers("127.0.0.1"), // the only DNS answer; the name itself does not resolve
    });
    expect(result).toEqual({ kind: "reading", body: READING });
    expect(seen).toEqual({ host: new URL(url("/")).host, auth: `Bearer ${TOKEN}`, path: "/v1/capacity" });
  });

  test("a real redirect is not followed", async () => {
    let movedHits = 0;
    const { url } = await serve((request, response) => {
      if (request.url === "/moved") { movedHits += 1; response.writeHead(200); response.end("{}"); return; }
      response.writeHead(302, { location: "/moved" });
      response.end();
    });
    const result = await fetchFarmCapacity(url("/v1/capacity"), TOKEN, 5000, { lookup: answers("127.0.0.1") });
    expect(result.kind).toBe("refused");
    expect(movedHits).toBe(0);
  });

  test("a silent router is cut off within the one time budget", async () => {
    const { url } = await serve(() => { /* never answers */ });
    const started = Date.now();
    const result = await fetchFarmCapacity(url("/v1/capacity"), TOKEN, 200, { lookup: answers("127.0.0.1") });
    expect(result.kind).toBe("failed");
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
