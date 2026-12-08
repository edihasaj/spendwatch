// The device label a Mac reports its sign-in state under: the environment, then the collectors' source file, then the
// short hostname. An explicit label that is not valid names no device at all.
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeviceLabel, sourceDeviceLabel } from "../src/source-device";
import { tempDir } from "./tmp";

function home(sourceEnv?: string): string {
  const directory = tempDir("source-device-home-");
  if (sourceEnv !== undefined) {
    mkdirSync(join(directory, ".config", "spendwatch"), { recursive: true });
    writeFileSync(join(directory, ".config", "spendwatch", "source.env"), sourceEnv);
  }
  return directory;
}

describe("the device label", () => {
  test("the environment label wins over the source file and the hostname", () => {
    expect(sourceDeviceLabel({
      env: { SPENDWATCH_SOURCE_LABEL: "studio" },
      home: home("SPENDWATCH_SOURCE_LABEL=macbook-server\n"),
      hostname: "other-host.local",
    })).toBe("studio");
  });

  test("the source file's label is used when the environment names none", () => {
    expect(sourceDeviceLabel({
      env: {},
      home: home("SPENDWATCH_BINARY=/x\nSPENDWATCH_SOURCE_LABEL=macbook-server\n"),
      hostname: "other-host.local",
    })).toBe("macbook-server");
  });

  test("otherwise the lowercase short hostname", () => {
    expect(sourceDeviceLabel({ env: {}, home: home(), hostname: "Edis-Mac-Studio.local" })).toBe("edis-mac-studio");
  });

  test("an explicit label that is not valid names no device, and is not replaced by the hostname", () => {
    expect(sourceDeviceLabel({ env: { SPENDWATCH_SOURCE_LABEL: "Bad Label" }, home: home(), hostname: "studio" })).toBeUndefined();
    expect(sourceDeviceLabel({ env: {}, home: home("SPENDWATCH_SOURCE_LABEL=mac_book\n"), hostname: "studio" })).toBeUndefined();
  });

  test("a hostname that is not a valid label names no device", () => {
    expect(sourceDeviceLabel({ env: {}, home: home(), hostname: "my mac" })).toBeUndefined();
    expect(sourceDeviceLabel({ env: {}, home: home(), hostname: "" })).toBeUndefined();
  });

  test("the label charset is a-z, 0-9 and hyphens, starting with a letter or digit, at most 63 characters", () => {
    expect(isDeviceLabel("macbook-server")).toBe(true);
    expect(isDeviceLabel("2studio")).toBe(true);
    expect(isDeviceLabel("a".repeat(63))).toBe(true);
    expect(isDeviceLabel("a".repeat(64))).toBe(false);
    expect(isDeviceLabel("-studio")).toBe(false);
    expect(isDeviceLabel("Studio")).toBe(false);
    expect(isDeviceLabel("studio.local")).toBe(false);
    expect(isDeviceLabel(undefined)).toBe(false);
  });
});
