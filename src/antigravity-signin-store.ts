// The coordinator's copy of each Gemini profile's sign-in state. The Gemini poll writes it through `POST /api/capacity/poll/signin`,
// and the hosted Capacity page reads the fresh rows when it renders. One row per (provider, device, profile): a newer state
// replaces the row, an older one never does, and a row older than SIGN_IN_STATE_MAX_AGE_MS is ignored at read time.
//
// Table `antigravity_signin` is created on first use, by the first writer that opens the database, as `capacity_poll` is.
// It has no earlier shape to migrate: it was never deployed without the device column.
import { coordinatorTransaction, type Database } from "./database";
import { CapacityPollStore, isCapacityValidationError, ReconnectingPollStore } from "./capacity-poll";
import {
  SIGN_IN_STATE_MAX_AGE_MS,
  sanitizeSignInState,
  type SignInStateReport,
} from "./antigravity-signin-state";

const MAX_REQUEST_BYTES = 16_384;
const MISSING_TABLE = /no such table:\s*antigravity_signin|relation ["']?antigravity_signin["']? does not exist|42P01/iu;
// Each database handle creates the table once. The managed PostgreSQL layer treats DDL as a schema change, so it is never repeated.
const ensured = new WeakSet<Database>();

function ensureTable(db: Database): void {
  if (ensured.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS antigravity_signin (
    provider TEXT NOT NULL, device TEXT NOT NULL, profile TEXT NOT NULL, account TEXT NOT NULL, signed_in_as TEXT,
    state TEXT NOT NULL, checked_at TEXT NOT NULL, checked_ms INTEGER NOT NULL,
    PRIMARY KEY (provider, device, profile))`);
  ensured.add(db);
}

/** Validates and stores one state. Throws the sanitizer's fixed message for a refused state, and stores nothing. */
export function recordSignInState(db: Database, value: unknown, now = Date.now()): SignInStateReport {
  const report = sanitizeSignInState(value, now);
  const checkedMs = Date.parse(report.checkedAt);
  ensureTable(db);
  coordinatorTransaction(db, () => {
    const row = db.query<{ checked_ms: number }, [string, string, string]>(
      "SELECT checked_ms FROM antigravity_signin WHERE provider=? AND device=? AND profile=?",
    ).get(report.provider, report.device, report.profile);
    // Requests can arrive out of order; an older reading never replaces a newer one.
    if (row && row.checked_ms > checkedMs) return;
    db.query(`INSERT INTO antigravity_signin(provider,device,profile,account,signed_in_as,state,checked_at,checked_ms)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(provider,device,profile) DO UPDATE SET account=excluded.account, signed_in_as=excluded.signed_in_as,
        state=excluded.state, checked_at=excluded.checked_at, checked_ms=excluded.checked_ms`)
      .run(report.provider, report.device, report.profile, report.account, report.signedInAs ?? null, report.state,
        report.checkedAt, checkedMs);
  });
  return report;
}

interface SignInRow {
  provider: string;
  device: string;
  profile: string;
  account: string;
  signed_in_as: string | null;
  state: string;
  checked_at: string;
  checked_ms: number;
}

function missingTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return MISSING_TABLE.test(message);
}

/**
 * The states the page may show at `nowMs`: stored, valid, and no older than SIGN_IN_STATE_MAX_AGE_MS. A row that fails
 * validation is dropped rather than shown, so a damaged row can never become a banner.
 */
export function freshSignInStates(db: Database, nowMs: number): SignInStateReport[] {
  let rows: SignInRow[];
  try {
    rows = db.query<SignInRow, []>(
      "SELECT provider, device, profile, account, signed_in_as, state, checked_at, checked_ms FROM antigravity_signin",
    ).all();
  } catch (error) {
    if (missingTable(error)) return [];
    throw error;
  }
  return rows.flatMap((row) => {
    if (nowMs - row.checked_ms > SIGN_IN_STATE_MAX_AGE_MS) return [];
    try {
      return [sanitizeSignInState({
        provider: row.provider,
        device: row.device,
        profile: row.profile,
        account: row.account,
        ...(row.signed_in_as ? { signedInAs: row.signed_in_as } : {}),
        state: row.state,
        checkedAt: row.checked_at,
      }, nowMs)];
    } catch {
      return [];
    }
  });
}

/**
 * `POST /api/capacity/poll/signin`. A malformed or unknown state is a 400 and stores nothing; a database failure is
 * rethrown so the server reports it as the fault it is.
 */
export async function handleSignInPublish(
  request: Request,
  source: CapacityPollStore | ReconnectingPollStore,
  now = Date.now(),
): Promise<Response> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_REQUEST_BYTES) {
    return Response.json({ error: "request too large" }, { status: 413 });
  }
  const text = await request.text();
  if (text.length > MAX_REQUEST_BYTES) return Response.json({ error: "request too large" }, { status: 413 });
  try {
    const body: unknown = JSON.parse(text);
    const run = <T>(action: (store: CapacityPollStore) => T): T =>
      source instanceof ReconnectingPollStore ? source.use(action) : action(source);
    run((store) => recordSignInState(store.db, body, now));
    return Response.json({ ok: true });
  } catch (error) {
    if (!isCapacityValidationError(error)) throw error;
    return Response.json({ error: "invalid capacity sign-in" }, { status: 400 });
  }
}
