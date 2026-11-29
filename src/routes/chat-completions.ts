/**
 * POST /v1/chat/completions (OpenAI-compatible).
 *
 * Flow so far: validate the body (src/routes/chat-validation.ts) -> resolve the alias or model
 * id (src/config/models.ts). Invalid requests and unknown models throw GatewayError, which the
 * server's error handler (src/server.ts) turns into a 400 with an OpenAI-style body.
 * A valid request still gets a temporary 501 until Unit 1.4b calls the adapter; 1.6 adds
 * streaming.
 */
import type { FastifyInstance } from "fastify";
import { type GatewayConfig, resolveModel } from "../config/models.js";
import { validateChatBody } from "./chat-validation.js";

export function registerChatCompletions(app: FastifyInstance, cfg: GatewayConfig): void {
  app.post("/v1/chat/completions", async (req, reply) => {
    const body = validateChatBody(req.body);
    resolveModel(cfg, body.model);
    // Temporary until Unit 1.4b. Deliberately not a GatewayError type: it is not a failure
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
