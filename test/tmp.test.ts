import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir, tempDir } from "./tmp";

describe("removeTempDir", () => {
  test("removes a registered directory and forgets it, so a repeat call spares a recreated path", () => {
    const dir = tempDir("spendwatch-tmp-test-");
    try {
      writeFileSync(join(dir, "sentinel"), "owned");
      removeTempDir(dir);
      expect(existsSync(dir)).toBe(false);

      mkdirSync(dir);
      writeFileSync(join(dir, "sentinel"), "recreated");
      removeTempDir(dir);
      expect(readFileSync(join(dir, "sentinel"), "utf8")).toBe("recreated");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not touch a directory it never registered", () => {
    const dir = mkdtempSync(join(tmpdir(), "spendwatch-tmp-unowned-"));
    try {
      writeFileSync(join(dir, "sentinel"), "unowned");
      removeTempDir(dir);
      expect(readFileSync(join(dir, "sentinel"), "utf8")).toBe("unowned");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
