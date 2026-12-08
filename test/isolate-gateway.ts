// Loaded before every test file (bunfig.toml). Spendwatch reads the gateway config installed on the machine
// whenever SPENDWATCH_GATEWAY_CONFIG is unset, so without this a Mac whose gateway gives a provider its own
// authDirectory, or a shell that exports a gateway variable, would turn the suite red. Each test that needs a
// gateway builds its own and names it explicitly.
import { afterAll } from "bun:test";
import { join } from "node:path";
import { removeTempDirs, tempDir } from "./tmp";

/** A gateway config path that never exists: the default for every test and for every CLI a test spawns. */
export const NO_GATEWAY_CONFIG = join(tempDir("spendwatch-no-gateway-"), "gateway.json");

process.env.SPENDWATCH_GATEWAY_CONFIG = NO_GATEWAY_CONFIG;
// Likewise the declared accounts for gateway Claude providers with no login directory of their own: a
// machine that pins one must not move an account a test is asserting, and a test that exercises the
// mapping names its own file.
export const NO_CLAUDE_PROVIDER_ACCOUNTS = join(tempDir("spendwatch-no-provider-accounts-"), "claude-provider-accounts.json");
process.env.SPENDWATCH_CLAUDE_PROVIDER_ACCOUNTS = NO_CLAUDE_PROVIDER_ACCOUNTS;
// Account labels come from the signed-in logins in the home directory (~/.claude.json, ~/.config/gh/hosts.yml), which
// bun resolves once at start, so a test cannot move them. Naming the accounts here keeps every test off those files.
process.env.SPENDWATCH_CLAUDE_ACCOUNT = "test-claude@example.com";
process.env.SPENDWATCH_COPILOT_ACCOUNT = "test-copilot";
for (const key of ["SPENDWATCH_GATEWAY_STATE", "SPENDWATCH_GATEWAY_SOURCE", "SPENDWATCH_GATEWAY_PROVIDER_MAP"]) delete process.env[key];

// Decoded Codex archives are cached across runs; no test may read or fill the real ~/.cache copy.
process.env.SPENDWATCH_CODEX_DECODED_CACHE = tempDir("spendwatch-codex-decoded-");

// Antigravity stores are found under the home directory, which bun resolves once at start: a Mac with
// `agy` sessions or T3 Antigravity providers must not fold its real conversations into a test.
process.env.SPENDWATCH_ANTIGRAVITY_HOME = join(tempDir("spendwatch-no-antigravity-"), "home");
// The Antigravity account pins are per-user state; each test run gets its own file, never the real one.
process.env.SPENDWATCH_ANTIGRAVITY_PINS = join(tempDir("spendwatch-no-pins-"), "antigravity-profiles.json");

// In a preload, afterAll runs once after the last test file: every directory the tests made goes then.
afterAll(removeTempDirs);
