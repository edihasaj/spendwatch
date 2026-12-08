// The device label this Mac reports its sign-in state under. It is the label the collectors stamp on their rows, so a
// coordinator state and a collector notice for the same Mac carry the same device and can replace each other.
//
// Order: SPENDWATCH_SOURCE_LABEL in the environment, then SPENDWATCH_SOURCE_LABEL in ~/.config/spendwatch/source.env
// (the file refresh-capacity.py reads), then the lowercase short hostname. An explicit label that is not valid is never
// replaced by the hostname: the caller gets no device and reports nothing, rather than a guess.
import { readFileSync } from "node:fs";
import { homedir, hostname as systemHostname } from "node:os";
import { join } from "node:path";

const DEVICE_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SOURCE_FILE_LIMIT = 4096;

export function isDeviceLabel(value: unknown): value is string {
  return typeof value === "string" && DEVICE_PATTERN.test(value);
}

export interface SourceDeviceOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  hostname?: string;
}

/** The device label for this Mac, or undefined when no valid label can be named. */
export function sourceDeviceLabel(options: SourceDeviceOptions = {}): string | undefined {
  const env = options.env ?? process.env;
  const fromEnvironment = env.SPENDWATCH_SOURCE_LABEL;
  if (fromEnvironment !== undefined && fromEnvironment !== "") {
    return isDeviceLabel(fromEnvironment) ? fromEnvironment : undefined;
  }
  const fromFile = readSourceFileLabel(join(options.home ?? homedir(), ".config", "spendwatch", "source.env"));
  if (fromFile !== undefined) return isDeviceLabel(fromFile) ? fromFile : undefined;
  const short = (options.hostname ?? systemHostname()).split(".")[0]?.toLowerCase() ?? "";
  return isDeviceLabel(short) ? short : undefined;
}

/** The `SPENDWATCH_SOURCE_LABEL=` line of the collectors' source file. A missing or unreadable file names nothing. */
function readSourceFileLabel(path: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8").slice(0, SOURCE_FILE_LIMIT);
  } catch {
    return undefined;
  }
  for (const line of text.split("\n")) {
    const separator = line.indexOf("=");
    if (separator > 0 && line.slice(0, separator) === "SPENDWATCH_SOURCE_LABEL") return line.slice(separator + 1).trim();
  }
  return undefined;
}
