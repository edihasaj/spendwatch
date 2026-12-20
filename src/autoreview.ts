// Where AutoReview keeps its `agent-usage.v1` ledger. Its controller writes the file itself, outside Spendwatch's own
// ledger directory; usage-ledger.ts reads it like every other ledger.
import { homedir } from "node:os";
import { join } from "node:path";

export const autoreviewLedger = (home = homedir()): string => join(home, ".autoreview", "usage", "cloudflare-jobs.jsonl");
