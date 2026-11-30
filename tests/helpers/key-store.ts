/** In-memory KeyStore for server tests (no database), plus a ready-made valid key. */
import type { KeyStore, StoredKey } from "../../src/auth/key-store.js";
import { displayPrefix, generateApiKey, hashApiKey } from "../../src/auth/keys.js";

export class MemoryKeyStore implements KeyStore {
  private readonly byHash = new Map<string, StoredKey>();

  add(name: string, opts: { revoked?: boolean } = {}): { key: string; stored: StoredKey } {
    const key = generateApiKey();
    const stored: StoredKey = {
      id: `key-${String(this.byHash.size + 1)}`,
      name,
      keyPrefix: displayPrefix(key),
      revoked: opts.revoked ?? false,
    };
    this.byHash.set(hashApiKey(key), stored);
    return { key, stored };
  }

  findByHash(hash: string): Promise<StoredKey | null> {
    return Promise.resolve(this.byHash.get(hash) ?? null);
  }
}

/** A store holding one valid key, and the headers that use it. */
export function testAuth(): {
  keyStore: MemoryKeyStore;
  key: string;
  keyId: string;
  headers: { authorization: string };
} {
  const keyStore = new MemoryKeyStore();
  const { key, stored } = keyStore.add("test client");
  return { keyStore, key, keyId: stored.id, headers: { authorization: `Bearer ${key}` } };
}
