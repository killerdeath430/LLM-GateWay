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

export function createPool(url: string | undefined): pg.Pool {
  if (!url) {
    throw new DatabaseSetupError("DATABASE_URL is not set (see .env.example)");
  }
  return new pg.Pool({ connectionString: url, max: 10 });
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
