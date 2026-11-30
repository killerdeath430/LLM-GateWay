/**
 * A KeyStore wrapper that keeps the gateway answering when Postgres is briefly unreachable
 * (decision D31, approved by the user on 2026-11-30).
 *
 *   - A key that was found (active or revoked) is remembered for `freshMs` (60 s): lookups in
 *     that window don't touch Postgres.
 *   - After that it is looked up again. If Postgres fails, a remembered result younger than
 *     `staleIfErrorMs` (1 h) is used instead of failing the request.
 *   - Unknown keys are never cached, so a key created a moment ago works immediately.
 *
 * Trade-off (accepted): a revoked key can keep working for up to 60 s, and for up to 1 h while
 * Postgres is down. Revocation is still checked on every refresh.
 *
 * Caller: src/index.ts wraps PgKeyStore with this; src/auth/hook.ts only sees a KeyStore.
 */
import type { KeyStore, StoredKey } from "./key-store.js";

interface Entry {
  key: StoredKey;
  at: number;
}

export class CachedKeyStore implements KeyStore {
  private readonly cache = new Map<string, Entry>();

  constructor(
    private readonly inner: KeyStore,
    private readonly opts: {
      freshMs: number;
      staleIfErrorMs: number;
      now?: () => number;
      /** Called when a stale entry is served because the inner store failed. */
      onStaleServed?: (err: unknown) => void;
    },
  ) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  async findByHash(hash: string): Promise<StoredKey | null> {
    const hit = this.cache.get(hash);
    const age = hit ? this.now() - hit.at : Infinity;
    if (hit && age < this.opts.freshMs) return hit.key;

    let found: StoredKey | null;
    try {
      found = await this.inner.findByHash(hash);
    } catch (err) {
      if (hit && age < this.opts.staleIfErrorMs) {
        this.opts.onStaleServed?.(err);
        return hit.key;
      }
      throw err;
    }
    if (found) this.cache.set(hash, { key: found, at: this.now() });
    else this.cache.delete(hash);
    return found;
  }
}
