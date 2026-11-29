/**
 * POST /v1/chat/completions (OpenAI-compatible).
 *
 * Unit 1.2: validates the body (src/routes/chat-validation.ts). Invalid requests throw
 * GatewayError, which the server's error handler (src/server.ts) turns into a 400 with an
 * OpenAI-style body. A valid request gets a temporary 501: no provider is connected yet.
 * Units 1.3/1.4 replace that with alias resolution and the adapter call; 1.6 adds streaming.
 */
import type { FastifyInstance } from "fastify";
import { validateChatBody } from "./chat-validation.js";

export function registerChatCompletions(app: FastifyInstance): void {
  app.post("/v1/chat/completions", async (req, reply) => {
    validateChatBody(req.body);
    // Temporary until Unit 1.3/1.4. Deliberately not a GatewayError type: it is not a failure
    // of the request or of a provider, and it must never reach request_logs.
    return reply.code(501).send({
      error: {
        message: "request is valid, but the gateway is not connected to providers yet",
        type: "not_implemented",
        code: "not_implemented",
        param: null,
      },
    });
  });
}
