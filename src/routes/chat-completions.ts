/**
 * POST /v1/chat/completions (OpenAI-compatible).
 *
 * Flow (non-streaming):
 *   validateChatBody (chat-validation.ts) -> resolveModel (src/config/models.ts)
 *   -> toChatRequest -> adapters[provider].complete(req, signal) -> toChatCompletion
 *   (openai-format.ts) -> 200 JSON.
 * Every failure is a GatewayError thrown along the way; the server's error handler
 * (src/server.ts) turns it into the right status and an OpenAI-style error body.
 *
 * The signal given to the adapter fires on either:
 *   - the provider's timeout from config/models.yaml -> adapter throws provider_timeout (504);
 *   - the client disconnecting -> the upstream request is cancelled, and nothing is answered.
 *
 * `stream: true` still gets a temporary 501 until Unit 1.6.
 */
import type { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { type GatewayConfig, resolveModel } from "../config/models.js";
import type { ProviderAdapter } from "../core/adapter.js";
import type { ProviderName } from "../core/types.js";
import { validateChatBody } from "./chat-validation.js";
import { toChatCompletion, toChatRequest } from "./openai-format.js";

export type AdapterRegistry = Partial<Record<ProviderName, ProviderAdapter>>;

/**
 * One AbortSignal for an upstream call: aborts with a TimeoutError after `timeoutMs`, or with an
 * AbortError if `res` (the raw HTTP response) closes before the answer was fully written,
 * which means the client went away. `done()` detaches the listener.
 */
export function upstreamSignal(
  res: EventEmitter & { writableFinished: boolean },
  timeoutMs: number,
): { signal: AbortSignal; clientGone: () => boolean; done: () => void } {
  const client = new AbortController();
  const onClose = () => {
    if (!res.writableFinished) {
      client.abort(new DOMException("client disconnected", "AbortError"));
    }
  };
  res.on("close", onClose);
  return {
    signal: AbortSignal.any([client.signal, AbortSignal.timeout(timeoutMs)]),
    clientGone: () => client.signal.aborted,
    done: () => res.off("close", onClose),
  };
}

export function registerChatCompletions(
  app: FastifyInstance,
  cfg: GatewayConfig,
  adapters: AdapterRegistry,
): void {
  app.post("/v1/chat/completions", async (req, reply) => {
    const body = validateChatBody(req.body);
    const target = resolveModel(cfg, body.model);

    if (body.stream) {
      // Temporary until Unit 1.6. Deliberately not a GatewayError type: it is not a failure of
      // the request or of a provider, and it must never reach request_logs.
      return reply.code(501).send({
        error: {
          message: "stream: true is not supported yet; send stream: false",
          type: "not_implemented",
          code: "not_implemented",
          param: "stream",
        },
      });
    }

    const adapter = adapters[target.provider];
    if (!adapter) {
      // buildServer checks this at startup, so reaching here is a wiring bug.
      throw new Error(`no adapter registered for ${target.provider}`);
    }

    const upstream = upstreamSignal(reply.raw, target.timeoutMs);
    let result;
    try {
      result = await adapter.complete(toChatRequest(body, target), upstream.signal);
    } catch (err) {
      if (!upstream.clientGone()) throw err;
    } finally {
      upstream.done();
    }
    if (result === undefined) {
      // The client went away mid-request, so nobody is listening. 499 ("client closed
      // request", as nginx uses it) keeps this out of the 5xx counts; the write is a no-op.
      return reply.code(499).send();
    }
    return toChatCompletion(result, target);
  });
}
