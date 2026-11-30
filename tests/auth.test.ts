/** Client API key checks on /v1/* (src/auth/hook.ts), in-process with an in-memory key store. */
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { KeyStore } from "../src/auth/key-store.js";
import { buildServer } from "../src/server.js";
import { realConfig } from "./helpers/config.js";
import { fakeAdapters } from "./helpers/fake-adapters.js";
import { MemoryKeyStore } from "./helpers/key-store.js";

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

function serve(keyStore: KeyStore) {
  app = buildServer({ config: realConfig, adapters: fakeAdapters().adapters, keyStore });
  // A probe route showing which key the hook attached (what request logging will record).
  app.get("/v1/whoami", (req) => ({ apiKeyId: req.apiKeyId }));
  return app;
}

const err401 = (message: string) => ({
  error: { message, type: "auth_error", code: "auth_error", param: null },
});
const MISSING = "missing API key: send it as 'Authorization: Bearer <key>'";
const INVALID = "invalid or revoked API key";

describe("client API keys", () => {
  const store = new MemoryKeyStore();
  const good = store.add("laptop");
  const revoked = store.add("old", { revoked: true });

  it.each([
    ["no header", undefined, MISSING],
    ["empty header", "", MISSING],
    ["not a bearer token", `Basic ${good.key}`, MISSING],
    ["raw key without Bearer", good.key, MISSING],
    ["unknown key", "Bearer gw_thisKeyWasNeverIssued", INVALID],
    ["revoked key", `Bearer ${revoked.key}`, INVALID],
    ["valid key with a typo", `Bearer ${good.key}x`, INVALID],
  ])("%s -> 401 auth_error", async (_name, authorization, message) => {
    const res = await serve(store).inject({
      method: "GET",
      url: "/v1/models",
      ...(authorization === undefined ? {} : { headers: { authorization } }),
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual(err401(message));
  });

  it("valid key -> 200, with the key's id attached to the request", async () => {
    const server = serve(store);
    const headers = { authorization: `Bearer ${good.key}` };
    expect((await server.inject({ method: "GET", url: "/v1/models", headers })).statusCode).toBe(
      200,
    );
    const who = await server.inject({ method: "GET", url: "/v1/whoami", headers });
    expect(who.json()).toEqual({ apiKeyId: good.stored.id });
  });

  it("protects POST /v1/chat/completions before any validation or provider call", async () => {
    const fakes = fakeAdapters();
    app = buildServer({ config: realConfig, adapters: fakes.adapters, keyStore: store });
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ model: "fast", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.statusCode).toBe(401);
    expect(fakes.groq.calls).toHaveLength(0);
  });

  it("keeps /health open without a key", async () => {
    const res = await serve(store).inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
  });

  it("answers 401 (not 404) for unknown /v1 paths without a key, so routes aren't revealed", async () => {
    const res = await serve(store).inject({ method: "GET", url: "/v1/secret-admin" });
    expect(res.statusCode).toBe(401);
  });

  it("a failing key store is a generic 500, not a 401 and not a leak", async () => {
    const broken: KeyStore = {
      findByHash: () => Promise.reject(new Error("connection refused to 10.0.0.5:5432")),
    };
    const res = await serve(broken).inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${good.key}` },
    });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ error: { type: "internal_error" } });
    expect(res.body).not.toContain("10.0.0.5");
  });
});
