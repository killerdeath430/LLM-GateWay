/** CachedKeyStore: 60 s fresh cache, stale-if-error up to 1 h (decision D31), with a fake clock. */
import { describe, expect, it } from "vitest";
import { CachedKeyStore } from "../src/auth/cached-key-store.js";
import type { KeyStore, StoredKey } from "../src/auth/key-store.js";

const KEY: StoredKey = { id: "k1", name: "laptop", keyPrefix: "gw_abcdef", revoked: false };

function setup() {
  let t = 0;
  let fail = false;
  let answer: StoredKey | null = KEY;
  let lookups = 0;
  const inner: KeyStore = {
    findByHash: () => {
      lookups++;
      return fail ? Promise.reject(new Error("ECONNREFUSED")) : Promise.resolve(answer);
    },
  };
  let staleServed = 0;
  const store = new CachedKeyStore(inner, {
    freshMs: 60_000,
    staleIfErrorMs: 3_600_000,
    now: () => t,
    onStaleServed: () => staleServed++,
  });
  return {
    store,
    advance: (ms: number) => (t += ms),
    setFail: (f: boolean) => (fail = f),
    setAnswer: (a: StoredKey | null) => (answer = a),
    lookups: () => lookups,
    staleServed: () => staleServed,
  };
}

describe("CachedKeyStore", () => {
  it("serves a found key from cache for 60 s, then looks it up again", async () => {
    const s = setup();
    expect(await s.store.findByHash("h")).toEqual(KEY);
    s.advance(59_999);
    expect(await s.store.findByHash("h")).toEqual(KEY);
    expect(s.lookups()).toBe(1);
    s.advance(1);
    await s.store.findByHash("h");
    expect(s.lookups()).toBe(2);
  });

  it("picks up a revocation on the next refresh", async () => {
    const s = setup();
    await s.store.findByHash("h");
    s.setAnswer({ ...KEY, revoked: true });
    expect((await s.store.findByHash("h"))?.revoked).toBe(false); // still fresh
    s.advance(60_000);
    expect((await s.store.findByHash("h"))?.revoked).toBe(true);
  });

  it("serves a cached key up to 1 h old when the store is unreachable", async () => {
    const s = setup();
    await s.store.findByHash("h");
    s.setFail(true);
    s.advance(3_599_999);
    expect(await s.store.findByHash("h")).toEqual(KEY);
    expect(s.staleServed()).toBe(1);
  });

  it("fails once the cached key is older than 1 h and the store is still down", async () => {
    const s = setup();
    await s.store.findByHash("h");
    s.setFail(true);
    s.advance(3_600_000);
    await expect(s.store.findByHash("h")).rejects.toThrow("ECONNREFUSED");
  });

  it("never caches unknown keys, and fails for them when the store is down", async () => {
    const s = setup();
    s.setAnswer(null);
    expect(await s.store.findByHash("h")).toBeNull();
    s.setAnswer(KEY);
    expect(await s.store.findByHash("h")).toEqual(KEY); // a just-created key works at once
    s.setFail(true);
    await expect(s.store.findByHash("other")).rejects.toThrow("ECONNREFUSED");
  });

  it("drops a key from the cache when it disappears from the store", async () => {
    const s = setup();
    await s.store.findByHash("h");
    s.advance(60_000);
    s.setAnswer(null);
    expect(await s.store.findByHash("h")).toBeNull();
    s.setFail(true);
    await expect(s.store.findByHash("h")).rejects.toThrow(); // nothing stale left to serve
  });
});
