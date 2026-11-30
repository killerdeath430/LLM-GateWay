/**
 * Unit 1.5: create a client API key for the gateway.
 * Usage: npm run create-key -- --name "my laptop"
 *
 * Prints the raw key exactly once. Only its SHA-256 hash and a display prefix are stored
 * (src/auth/keys.ts), so a lost key cannot be recovered: create a new one instead.
 */
import { parseArgs } from "node:util";
import { PgKeyStore } from "../src/auth/key-store.js";
import { checkDatabase, createPool, DatabaseSetupError } from "../src/db.js";

const { values } = parseArgs({ options: { name: { type: "string" } } });
const name = values.name?.trim() ?? "";
if (name === "" || name.length > 100) {
  console.error('usage: npm run create-key -- --name "<label, 1-100 chars>"');
  process.exit(1);
}

const url = process.env.DATABASE_URL;
let pool;
try {
  pool = createPool(url);
  await checkDatabase(pool, url);
} catch (err) {
  if (err instanceof DatabaseSetupError) {
    console.error(err.message);
    await pool?.end();
    process.exit(1);
  }
  throw err;
}

try {
  const { key, stored } = await new PgKeyStore(pool).create(name);
  console.log(`created key "${stored.name}" (id ${stored.id}, prefix ${stored.keyPrefix})\n`);
  console.log(`  ${key}\n`);
  console.log("Save it now: it is shown only once and cannot be recovered.");
  console.log("Use it as: Authorization: Bearer <key>  (OpenAI SDKs: apiKey)");
} finally {
  await pool.end();
}
