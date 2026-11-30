/**
 * Gateway-issued client API keys: generation, hashing, and reading them from requests.
 *
 * Format: "gw_" + 32 random bytes as base64url (43 chars), i.e. 256 bits of randomness.
 *
 * Storage: only SHA-256(key) is stored (api_keys.key_hash), plus a short display prefix so a
 * human can tell keys apart. Why a fast hash and not bcrypt/argon2: those exist to slow down
 * guessing of low-entropy, human-chosen passwords. A 256-bit random key can't be guessed, so a
 * plain hash is safe, and being deterministic it allows an indexed lookup by hash. The raw key
 * is shown once at creation and never stored or logged.
 *
 * Callers: src/auth/key-store.ts (create), src/auth/hook.ts (check each request),
 * scripts/create-key.ts.
 */
import { createHash, randomBytes } from "node:crypto";

export const KEY_PREFIX = "gw_";
/** How many characters of the key are kept for display: "gw_" + 6. */
export const DISPLAY_PREFIX_LENGTH = KEY_PREFIX.length + 6;

export function generateApiKey(): string {
  return KEY_PREFIX + randomBytes(32).toString("base64url");
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/** The part of a key that is safe to store and show, e.g. "gw_Ab12cd". */
export function displayPrefix(key: string): string {
  return key.slice(0, DISPLAY_PREFIX_LENGTH);
}

/**
 * Reads the key from an Authorization header ("Bearer <key>", as OpenAI SDKs send it).
 * Returns null when the header is missing or not a single non-empty bearer token.
 */
export function parseBearer(header: string | undefined): string | null {
  if (header === undefined) return null;
  const match = /^Bearer[ ]+(\S+)[ ]*$/i.exec(header);
  return match?.[1] ?? null;
}
