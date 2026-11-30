/**
 * PgKeyStore against the real local Postgres (docker compose, migrated).
 * Run with `npm run test:db`; `npm test` excludes tests/db/.
 *
 * Proves the brief's requirement that the database contains only hashes: after creating a key,
 * no column of its row contains the raw key or its secret part.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgKeyStore } from "../../src/auth/key-store.js";
import { displayPrefix, hashApiKey } from "../../src/auth/keys.js";
import { checkDatabase, createPool } from "../../src/db.js";

const url = process.env.DATABASE_URL;
const pool = createPool(url);
const store = new PgKeyStore(pool);
const label = `test-${randomUUID()}`; // unique, so cleanup only touches this run's rows

beforeAll(async () => {
  await checkDatabase(pool, url);
});

afterAll(async () => {
  await pool.query("DELETE FROM api_keys WHERE name = $1", [label]);
  await pool.end();
});

describe("PgKeyStore (real Postgres)", () => {
  it("stores only the hash and display prefix, never the raw key", async () => {
    const { key, stored } = await store.create(label);

    const res = await pool.query<{ row: string; key_hash: string; key_prefix: string }>(
      "SELECT row_to_json(k)::text AS row, key_hash, key_prefix FROM api_keys k WHERE id = $1",
      [stored.id],
    );
    const row = res.rows[0];
    expect(row?.key_hash).toBe(hashApiKey(key));
    expect(row?.key_prefix).toBe(displayPrefix(key));
    // Neither the full key nor the secret part after the display prefix appears anywhere.
    expect(row?.row).not.toContain(key);
    expect(row?.row).not.toContain(key.slice(displayPrefix(key).length));
  });

  it("finds a key by its hash, reports revocation, and returns null for unknown hashes", async () => {
    const { key, stored } = await store.create(label);
    expect(await store.findByHash(hashApiKey(key))).toEqual({
      id: stored.id,
      name: label,
      keyPrefix: displayPrefix(key),
      revoked: false,
    });

    expect(await store.revoke(stored.id)).toBe(true);
    expect(await store.revoke(stored.id)).toBe(false); // already revoked
    expect((await store.findByHash(hashApiKey(key)))?.revoked).toBe(true);

    expect(await store.findByHash(hashApiKey("gw_not-a-real-key"))).toBeNull();
  });
});
