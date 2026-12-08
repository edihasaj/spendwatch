// The terminal side of `spendwatch antigravity-status [--json]`: arguments, output and the exit code.
// The judgement itself is in antigravity-status.ts.
import { antigravityStatus, AntigravityStatusError, type AntigravityStatusOptions } from "./antigravity-status";

export interface AntigravityStatusIO extends AntigravityStatusOptions {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export function antigravityStatusHelp(): string {
  return `spendwatch antigravity-status [--json]

Lists the T3 Antigravity (Gemini Primary and Secondary) profiles that need a sign-in: a profile signed in as another
account, or pinned to an account with no readable sign-in. Reads local sign-in files and account pins only; it never
contacts Google. Collectors run this command and publish each record with their own device.

Exit 0 whenever the profiles could be judged, including when a pin could not be written: that problem is named on
stderr and the profile is simply not judged against a pin yet. Exit 1 only when the pin file is unreadable, because then
nothing can be judged at all.

  --json   print the records as a JSON array of authentication-required objects (no device field)`;
}

/** Returns the exit code, or undefined when argv is not this command. */
export function runAntigravityStatusCommand(argv: string[], io: AntigravityStatusIO = {}): number | undefined {
  if (argv[0] !== "antigravity-status") return undefined;
  const out = io.stdout ?? ((text: string) => process.stdout.write(text));
  const err = io.stderr ?? ((text: string) => process.stderr.write(text));
  const rest = argv.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    out(`${antigravityStatusHelp()}\n`);
    return 0;
  }
  const unknown = rest.find((value) => value !== "--json");
  if (unknown !== undefined) {
    err(`unknown option ${JSON.stringify(unknown)}\n\n${antigravityStatusHelp()}\n`);
    return 2;
  }
  let status: ReturnType<typeof antigravityStatus>;
  try {
    status = antigravityStatus({ base: io.base, pinsPath: io.pinsPath });
  } catch (error) {
    err(error instanceof AntigravityStatusError ? `${error.message}\n` : "Antigravity sign-in status could not be read.\n");
    return 1;
  }
  if (rest.includes("--json")) {
    out(`${JSON.stringify(status.records, null, 2)}\n`);
  } else if (status.lines.length) {
    for (const line of status.lines) out(`${line}\n`);
  } else {
    out("Every Antigravity profile is signed in as its pinned account.\n");
  }
  // Problems are the judgement's own fixed sentences, on stderr; they never change the exit code.
  for (const problem of status.problems) err(`${problem}\n`);
  return 0;
}
