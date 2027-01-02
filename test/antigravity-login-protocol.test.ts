// The rules `spendwatch antigravity-login` applies to what agy says and to what a user pastes. Each is a pure check.
import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import {
  RpcReplies,
  decodeKeyringValue,
  isSignInCallback,
  rpcLine,
  signInAccount,
  signInStartFrom,
  type SignInRedirect,
} from "../src/antigravity-login-protocol";

const STATE = "state-synthetic-0001";
const REDIRECT: SignInRedirect = { port: 51234, path: "/auth/callback", state: STATE };
const LOOPBACK = "http://localhost:51234/auth/callback";

function signInUrl(redirect: string, state = STATE): string {
  return `https://accounts.google.com/o/oauth2/v2/auth?client_id=synthetic&redirect_uri=${encodeURIComponent(redirect)}&state=${state}`;
}

describe("sign-in URL from agy", () => {
  test("reads the loopback redirect and the state from a Google sign-in URL", () => {
    expect(signInStartFrom(signInUrl(LOOPBACK))).toEqual({
      url: signInUrl(LOOPBACK),
      redirect: { port: 51234, path: "/auth/callback", state: STATE },
    });
  });

  test("ignores anything that is not an https sign-in with a loopback redirect", () => {
    expect(signInStartFrom("http://accounts.google.com/?redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fauth%2Fcallback")).toBeUndefined();
    expect(signInStartFrom(signInUrl("https://evil.example/auth/callback"))).toBeUndefined();
    expect(signInStartFrom(signInUrl("http://evil.example:51234/auth/callback"))).toBeUndefined();
    expect(signInStartFrom(signInUrl("http://localhost:51234/auth/callback").replace(/redirect_uri=[^&]*/, ""))).toBeUndefined();
    expect(signInStartFrom("not a url")).toBeUndefined();
  });

  test("accepts 127.0.0.1 as the loopback host", () => {
    expect(signInStartFrom(signInUrl("http://127.0.0.1:51234/auth/callback"))?.redirect.port).toBe(51234);
  });
});

describe("pasted callback", () => {
  const cases: Array<[string, boolean, string]> = [
    [`http://localhost:51234/auth/callback?code=c&state=${STATE}`, true, "the callback of this sign-in"],
    [`http://127.0.0.1:51234/auth/callback?code=c&state=${STATE}`, true, "127.0.0.1 on the same port"],
    [`http://localhost:51234/auth/callback?error=access_denied&state=${STATE}`, true, "a denied sign-in is still agy's callback"],
    [`${LOOPBACK}?code=&error=access_denied&state=${STATE}`, true, "a nonblank error with an empty code"],
    [`${LOOPBACK}?code=+c%20&error=%C2%A0&state=${STATE}`, true, "a padded code with a blank error"],
    [`https://localhost:51234/auth/callback?code=c&state=${STATE}`, false, "https is not agy's listener"],
    [`http://evil.example:51234/auth/callback?code=c&state=${STATE}`, false, "another host"],
    [`http://localhost:51235/auth/callback?code=c&state=${STATE}`, false, "another port"],
    [`http://localhost:51234/other?code=c&state=${STATE}`, false, "another path"],
    [`http://localhost:51234/auth/callback?state=${STATE}`, false, "no code and no error"],
    [`${LOOPBACK}?code=&state=${STATE}`, false, "an empty code"],
    [`${LOOPBACK}?error&state=${STATE}`, false, "an error without a value"],
    [`${LOOPBACK}?code=+%09%20&state=${STATE}`, false, "a code containing only ASCII whitespace"],
    [`${LOOPBACK}?error=%C2%A0%E3%80%80&state=${STATE}`, false, "an error containing only Unicode whitespace"],
    [`${LOOPBACK}?code=&error=+&state=${STATE}`, false, "an empty code and a blank error"],
    [`http://localhost:51234/auth/callback?code=c&state=other`, false, "a different state"],
    [`http://localhost:51234/auth/callback?code=c`, false, "a state-less callback to a sign-in that had one"],
    [`http://user:pw@localhost:51234/auth/callback?code=c&state=${STATE}`, false, "credentials in the URL"],
    ["not a url", false, "not a URL"],
  ];
  for (const [candidate, accepted, why] of cases) {
    test(`${accepted ? "accepts" : "rejects"} ${why}`, () => {
      expect(isSignInCallback(candidate, REDIRECT)).toBe(accepted);
    });
  }

  test("a sign-in that carried no state accepts a callback with none", () => {
    expect(isSignInCallback("http://localhost:51234/auth/callback?code=c", { port: 51234, path: "/auth/callback" })).toBe(true);
  });
});

describe("keychain value", () => {
  test("unwraps the go-keyring base64 form and leaves plain JSON alone", () => {
    const json = '{"id_token_email":"edi@joinfella.com"}';
    expect(decodeKeyringValue(`go-keyring-base64:${Buffer.from(json).toString("base64")}`)).toBe(json);
    expect(decodeKeyringValue(json)).toBe(json);
  });

  test("names the account of a sign-in only when it carries an access token and an address", () => {
    const ok = JSON.stringify({ token: { access_token: "ACCESS-SYNTHETIC" }, id_token_email: "edi@joinfella.com" });
    expect(signInAccount(ok)).toBe("edi@joinfella.com");
    expect(signInAccount(JSON.stringify({ token: {}, id_token_email: "edi@joinfella.com" }))).toBeUndefined();
    expect(signInAccount(JSON.stringify({ token: { access_token: "x" }, id_token_email: "not-an-address" }))).toBeUndefined();
    expect(signInAccount(JSON.stringify({ token: { access_token: "x" } }))).toBeUndefined();
    expect(signInAccount("{not json")).toBeUndefined();
    expect(signInAccount("null")).toBeUndefined();
  });
});

describe("JSON-RPC lines", () => {
  test("writes one newline-terminated JSON-RPC 2.0 request", () => {
    expect(rpcLine({ id: 1, method: "initialize" })).toBe('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
  });

  test("matches each reply to its request, including one that arrives before it is asked for", async () => {
    const stdout = new PassThrough();
    const replies = new RpcReplies(stdout);
    stdout.write('{"jsonrpc":"2.0","id":2,"result":{"early":true}}\n');
    stdout.write("this line is not json\n");
    stdout.write('{"jsonrpc":"2.0","id":1,"result":{"ok":1}}\n');
    expect(await replies.reply(1)).toEqual({ jsonrpc: "2.0", id: 1, result: { ok: 1 } });
    expect(await replies.reply(2)).toMatchObject({ result: { early: true } });
    replies.close();
    stdout.end();
  });
});
