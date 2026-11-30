/**
 * Where client keys live. The auth hook (src/auth/hook.ts) only needs `findByHash`, so it depends
 * on the small KeyStore interface; tests use an in-memory store and the real server uses
 * PgKeyStore over the api_keys table (migrations/001_init.sql).
 */
import type pg from "pg";
import { displayPrefix, generateApiKey, hashApiKey } from "./keys.js";

export interface StoredKey {
  id: string;
  name: string;
  keyPrefix: string;
  revoked: boolean;
}

export interface KeyStore {
  /** The key whose hash matches, revoked or not; null if none. */
  findByHash(hash: string): Promise<StoredKey | null>;
}

interface KeyRow {
  id: string;
  name: string;
  key_prefix: string;
  revoked_at: Date | null;
}

const toStored = (r: KeyRow): StoredKey => ({
  id: r.id,
  name: r.name,
  keyPrefix: r.key_prefix,
  revoked: r.revoked_at !== null,
});

export class PgKeyStore implements KeyStore {
  constructor(private readonly pool: pg.Pool) {}

  async findByHash(hash: string): Promise<StoredKey | null> {
    const res = await this.pool.query<KeyRow>(
      "SELECT id, name, key_prefix, revoked_at FROM api_keys WHERE key_hash = $1",
      [hash],
    );
    const row = res.rows[0];
    return row ? toStored(row) : null;
  }

  /**
   * Creates a key and returns the raw value. This is the only moment it exists outside the
   * client: only its hash and display prefix are written to the database.
   */
  async create(name: string): Promise<{ key: string; stored: StoredKey }> {
    const key = generateApiKey();
    const res = await this.pool.query<KeyRow>(
      `INSERT INTO api_keys (name, key_prefix, key_hash) VALUES ($1, $2, $3)
       RETURNING id, name, key_prefix, revoked_at`,
      [name, displayPrefix(key), hashApiKey(key)],
    );
    const row = res.rows[0];
    if (!row) throw new Error("insert into api_keys returned no row");
    return { key, stored: toStored(row) };
  }

  /** Marks a key revoked (kept for request_logs history). Returns false if no such active key. */
  async revoke(id: string): Promise<boolean> {
    const res = await this.pool.query(
      "UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL",
      [id],
    );
    return res.rowCount === 1;
  }
}
