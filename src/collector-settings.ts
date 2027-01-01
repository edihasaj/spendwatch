// Per-machine collector settings. The environment wins, then the collectors' source file
// (~/.config/spendwatch/source.env, the file refresh-capacity.py reads), the same order the device label uses.
// A missing or unreadable file names nothing.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SOURCE_FILE_LIMIT = 4096;

export interface CollectorSettingOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/** The trimmed value of `key`, or undefined when neither the environment nor the source file names it. */
export function collectorSetting(key: string, options: CollectorSettingOptions = {}): string | undefined {
  const fromEnvironment = (options.env ?? process.env)[key]?.trim();
  if (fromEnvironment) return fromEnvironment;
  const fromFile = readSourceFileValue(join(options.home ?? homedir(), ".config", "spendwatch", "source.env"), key)?.trim();
  return fromFile || undefined;
}

/** The value of `key=value` in a KEY=VALUE source file. A missing or unreadable file names nothing. */
export function readSourceFileValue(path: string, key: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8").slice(0, SOURCE_FILE_LIMIT);
  } catch {
    return undefined;
  }
  for (const line of text.split("\n")) {
    const separator = line.indexOf("=");
    if (separator > 0 && line.slice(0, separator) === key) return line.slice(separator + 1).trim();
  }
  return undefined;
}
