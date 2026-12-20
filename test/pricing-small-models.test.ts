import { expect, test } from "bun:test";
import { priceFor } from "../src/pricing";
import { sourceLabel } from "../src/reports";
import { LEDGER_SOURCES } from "../src/usage-ledger";

test("small OpenAI models and embeddings have their own price, not the full model's", () => {
  const rate = (model: string) => { const { input, output, cachedInput } = priceFor(model); return [input, output, cachedInput]; };
  expect(rate("gpt-5-mini-2025-08-07")).toEqual([0.25, 2, 0.025]);
  expect(rate("gpt-5-nano")).toEqual([0.05, 0.4, 0.005]);
  expect(rate("gpt-4o-mini-2024-07-18")).toEqual([0.15, 0.6, 0.075]);
  expect(rate("gpt-4.1-mini-2025-04-14")).toEqual([0.4, 1.6, 0.1]);
  expect(rate("gpt-4o-2024-11-20")).toEqual([2.5, 10, 1.25]);
  expect(rate("text-embedding-3-small").slice(0, 2)).toEqual([0.02, 0]);
  expect(rate("gpt-5-2025-08-07")).toEqual([1.25, 10, 0.125]);
  expect(rate("gpt-5.4-mini")).toEqual([0.75, 4.5, 0.075]);
});

test("server products are a ledger source with a readable name", () => {
  expect(LEDGER_SOURCES).toContain("products");
  expect(sourceLabel("studio:products")).toBe("studio · Server products");
});
