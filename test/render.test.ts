import { expect, test } from "bun:test";
import { fmtTok } from "../src/render";

test("promotes thousands that round to a million", () => {
  expect(fmtTok(999_949)).toBe("999.9k");
  expect(fmtTok(999_950)).toBe("1.0M");
  expect(fmtTok(999_999)).toBe("1.0M");
  expect(fmtTok(1_000_000)).toBe("1.0M");
});

test("promotes millions that round to a billion", () => {
  expect(fmtTok(999_949_999)).toBe("999.9M");
  expect(fmtTok(999_950_000)).toBe("1.0B");
  expect(fmtTok(999_999_999)).toBe("1.0B");
  expect(fmtTok(1_000_000_000)).toBe("1.0B");
});

test("keeps ordinary token counts in their existing format", () => {
  expect(fmtTok(999)).toBe("999");
  expect(fmtTok(1_000)).toBe("1.0k");
  expect(fmtTok(1_240)).toBe("1.2k");
  expect(fmtTok(1_240_000)).toBe("1.2M");
  expect(fmtTok(1_240_000_000)).toBe("1.2B");
});
