// A read-only stub keychain for the disposable home `agy` refreshes a sign-in in.
//
// `agy` saves a refreshed token to the login keychain first (go-keyring, which runs `/usr/bin/security`) and only
// falls back to `antigravity-oauth-token` when that fails. In a disposable `HOME` there is no keychain, so macOS showed
// "A keychain cannot be found to store 'antigravity'" with a Reset To Defaults button on every refresh, every five
// minutes on the collector Mac. The home therefore gets its own empty keychain, set as that home's default (macOS keeps
// the search list under `HOME`, so the user's own keychains are never listed, read or changed), and the keychain and
// its folder are made read-only: the save fails at once with no dialog and the token lands in the file, as before. A
// writable keychain would not do: `agy` would move the token into it and delete the file this collector reads.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export type SecurityRunner = (home: string, args: string[]) => void;

const runSecurity: SecurityRunner = (home, args) => {
  execFileSync("/usr/bin/security", args, { env: { HOME: home, PATH: "/usr/bin:/bin" }, stdio: "ignore", timeout: 15_000 });
};

export const stubKeychainDirectory = (home: string): string => join(home, "Library", "Keychains");

/** Best effort: without a stub `agy` behaves as before, so nothing here throws. */
export function provisionStubKeychain(home: string, options: { platform?: NodeJS.Platform; security?: SecurityRunner } = {}): boolean {
  if ((options.platform ?? process.platform) !== "darwin") return false;
  const security = options.security ?? runSecurity;
  const directory = stubKeychainDirectory(home);
  const keychain = join(directory, "login.keychain-db");
  if (existsSync(keychain)) return true;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    security(home, ["create-keychain", "-p", "", keychain]);
    // The default must be set while the keychain is still writable: macOS refuses a read-only one as the default.
    security(home, ["list-keychains", "-d", "user", "-s", keychain]);
    security(home, ["default-keychain", "-d", "user", "-s", keychain]);
    chmodSync(keychain, 0o400);
    chmodSync(directory, 0o500);
    return true;
  } catch {
    try { chmodSync(directory, 0o700); } catch { /* absent */ }
    return false;
  }
}

/** Makes the stub's folder writable again so the disposable home can be removed. */
export function releaseStubKeychain(home: string): void {
  const directory = stubKeychainDirectory(home);
  try {
    const info = lstatSync(directory);
    if (info.isDirectory() && !info.isSymbolicLink() && (info.mode & 0o200) === 0) chmodSync(directory, 0o700);
  } catch { /* absent */ }
}
