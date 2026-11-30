/**
 * POST /v1/chat/completions (OpenAI-compatible).
 *
 * Flow:
 *   validateChatBody (chat-validation.ts) -> resolveModel (src/config/models.ts)
 *   -> toChatRequest ->
 *      stream: false -> adapters[provider].complete(req, signal) -> toChatCompletion
 *                       (openai-format.ts) -> 200 JSON
 *      stream: true  -> adapters[provider].stream(req, signal) -> streamToClient (sse.ts)
 *                       -> 200 text/event-stream ... data: [DONE]
 * Every failure is a GatewayError thrown along the way; the server's error handler
 * (src/server.ts) turns it into the right status and an OpenAI-style error body.
 *
 * The signal given to the adapter fires on either:
 *   - the provider's timeout from config/models.yaml -> adapter throws provider_timeout (504);
 *   - the client disconnecting -> the upstream request is cancelled, and nothing is answered.
 */
import type { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { type GatewayConfig, resolveModel } from "../config/models.js";
import type { ProviderAdapter } from "../core/adapter.js";
import type { ProviderName, StreamChunk } from "../core/types.js";
import { finishRecord } from "../logging/request-hooks.js";
import type { RequestRecord } from "../logging/request-log.js";
import { validateChatBody } from "./chat-validation.js";
import { toChatCompletion, toChatRequest } from "./openai-format.js";
import { streamToClient } from "./sse.js";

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

/**
 * Passes stream chunks through unchanged while noting, for the request log, the answer length,
 * the final usage and model, and how long the provider side took (adapter call -> last chunk).
 */
async function* observe(
  chunks: AsyncIterable<StreamChunk>,
  rec: RequestRecord,
): AsyncGenerator<StreamChunk> {
  const t0 = performance.now();
  try {
    for await (const c of chunks) {
      if (c.type === "delta") {
        rec.answerChars += c.text.length;
      } else {
        rec.completed = true;
        rec.usage = c.usage;
        rec.answeringModel = c.model;
        // Recorded here, not only in `finally`: the consumer stops pulling after "done", so this
        // generator stays suspended at the yield below and its finally block never runs.
        rec.upstreamMs = performance.now() - t0;
      }
      yield c;
    }
  } finally {
    // Error paths (provider failure, client abort) end the loop by throwing: time them here.
    rec.upstreamMs ??= performance.now() - t0;
  }
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

export function registerChatCompletions(
  app: FastifyInstance,
  cfg: GatewayConfig,
  adapters: AdapterRegistry,
): void {
  app.post("/v1/chat/completions", async (req, reply) => {
    const rec = req.record;
    if (!rec) throw new Error("request record missing (request-log hooks not registered)");
    // What the client asked for, recorded even if validation fails below.
    const raw = isObject(req.body) ? req.body : {};
    rec.requestedModel = typeof raw.model === "string" ? raw.model : null;
    rec.stream = raw.stream === true;

    const body = validateChatBody(req.body);
    rec.messages = body.messages;
    const target = resolveModel(cfg, body.model);
    rec.target = { id: target.id, provider: target.provider, providerModel: target.providerModel };

    const adapter = adapters[target.provider];
    if (!adapter) {
      // buildServer checks this at startup, so reaching here is a wiring bug.
      throw new Error(`no adapter registered for ${target.provider}`);
    }
    const chatReq = toChatRequest(body, target);
    const upstream = upstreamSignal(reply.raw, target.timeoutMs);

    if (body.stream) {
      let gone = false;
      try {
        await streamToClient({
          req,
          reply,
          chunks: observe(adapter.stream(chatReq, upstream.signal), rec)[Symbol.asyncIterator](),
          target,
          clientGone: upstream.clientGone,
        });
      } catch (err) {
        // Only failures before the first chunk get here (later ones are sent in-band by
        // streamToClient): answer them like a non-streaming error.
        if (!upstream.clientGone()) throw err;
        gone = true;
      } finally {
        upstream.done();
      }
      if (gone) {
        finishRecord(req, 499);
        return reply.code(499).send();
      }
      return reply;
    }

    let result;
    const t0 = performance.now();
    try {
      result = await adapter.complete(chatReq, upstream.signal);
    } catch (err) {
      if (!upstream.clientGone()) throw err;
    } finally {
      rec.upstreamMs = performance.now() - t0;
      upstream.done();
    }
    if (result === undefined) {
      // The client went away mid-request, so nobody is listening. 499 ("client closed
      // request", as nginx uses it) keeps this out of the 5xx counts; the write is a no-op.
      finishRecord(req, 499);
      return reply.code(499).send();
    }
    rec.completed = true;
    rec.usage = result.usage;
    rec.answeringModel = result.model;
    rec.answerChars = result.content.length;
    req.timing.ttfbMs = performance.now() - req.timing.startMs; // sent in one piece
    return toChatCompletion(result, target);
  });
}
