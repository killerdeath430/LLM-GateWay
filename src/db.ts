/**
 * Postgres connection pool and a startup check.
 * Callers: src/index.ts (gateway startup), scripts/create-key.ts.
 *
 * checkDatabase() turns the two common setup mistakes into one clear sentence instead of a
 * stack trace: Postgres not running, or migrations not applied. Messages name the host and port
 * but never the full DATABASE_URL, which contains the password.
 */
import pg from "pg";

export class DatabaseSetupError extends Error {
  override name = "DatabaseSetupError";
}

export interface PoolOptions {
  /**
   * Called when an IDLE pooled connection fails, e.g. Postgres restarts or shuts down and
   * terminates it ("terminating connection due to administrator command"). The pool discards
   * that connection and opens a new one on the next query.
   */
  onIdleError?: (err: Error) => void;
  /** Shows up in pg_stat_activity; lets tests find this pool's connections. */
  applicationName?: string;
}

export function createPool(url: string | undefined, opts: PoolOptions = {}): pg.Pool {
  if (!url) {
    throw new DatabaseSetupError("DATABASE_URL is not set (see .env.example)");
  }
  // Bounded waits: if Postgres hangs instead of refusing, a key lookup or log write gives up
  // after 5 s rather than piling up (auth then serves cached keys; the log write is counted).
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    connectionTimeoutMillis: 5_000,
    query_timeout: 5_000,
    application_name: opts.applicationName ?? "llm-gateway",
  });
  // REQUIRED, not optional: pg reports a failed idle connection as an 'error' event on the
  // pool, and a Node 'error' event without a listener crashes the process. Found by the
  // Unit 1.7 outage drill: stopping Postgres killed the gateway until this listener existed.
  pool.on("error", (err) => {
    opts.onIdleError?.(err);
  });
  return pool;
}

function where(url: string | undefined): string {
  try {
    const u = new URL(url ?? "");
    return `${u.hostname}:${u.port || "5432"}`;
  } catch {
    return "the configured host";
  }
}

/** Throws DatabaseSetupError unless Postgres answers and the api_keys table exists. */
export async function checkDatabase(pool: pg.Pool, url: string | undefined): Promise<void> {
  let table: string | null;
  try {
    const res = await pool.query<{ t: string | null }>(
      "SELECT to_regclass('public.api_keys') AS t",
    );
    table = res.rows[0]?.t ?? null;
  } catch (err) {
    throw new DatabaseSetupError(
      `cannot reach Postgres at ${where(url)} (${(err as Error).message}). ` +
        "Is it running? Try: docker compose up -d",
    );
  }
  if (table === null) {
    throw new DatabaseSetupError("table api_keys does not exist. Run: npm run migrate");
  }
}
