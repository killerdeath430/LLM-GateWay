/**
 * Client authentication for every /v1/* route (registered in src/server.ts). /health stays open.
 *
 *   no or malformed Authorization header -> 401 auth_error "missing API key ..."
 *   unknown or revoked key               -> 401 auth_error "invalid or revoked API key"
 *                                           (one message for both, so a caller can't tell
 *                                           whether a guessed key ever existed)
 *   key store unreachable                -> 500 internal_error (detail logged, not returned)
 *   valid key                            -> request.apiKeyId is set; request continues
 *
 * The raw key is hashed and looked up by hash (src/auth/keys.ts); it is never logged or stored.
 * request.apiKeyId is what the request log (Unit 1.7) records.
 */
import type { FastifyInstance } from "fastify";
import { GatewayError } from "../core/errors.js";
import type { KeyStore } from "./key-store.js";
import { hashApiKey, parseBearer } from "./keys.js";

declare module "fastify" {
  interface FastifyRequest {
    /** api_keys.id of the authenticated client; null on routes without auth (/health). */
    apiKeyId: string | null;
  }
}

function needsAuth(url: string): boolean {
  return url === "/v1" || url.startsWith("/v1/") || url.startsWith("/v1?");
}

export function registerAuth(app: FastifyInstance, store: KeyStore): void {
  app.decorateRequest("apiKeyId", null);

  app.addHook("onRequest", async (req) => {
    if (!needsAuth(req.url)) return;

    const key = parseBearer(req.headers.authorization);
    if (key === null) {
      throw new GatewayError(
        "auth_error",
        "missing API key: send it as 'Authorization: Bearer <key>'",
      );
    }

    let found;
    try {
      found = await store.findByHash(hashApiKey(key));
    } catch (err) {
      req.log.error({ err }, "key store lookup failed");
      throw new GatewayError("internal_error", "authentication is temporarily unavailable");
    }
    if (found === null || found.revoked) {
      throw new GatewayError("auth_error", "invalid or revoked API key");
    }
    req.apiKeyId = found.id;
  });
}
