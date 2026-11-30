/**
 * Streams an adapter's chunks to the client as OpenAI-format Server-Sent Events.
 * Caller: src/routes/chat-completions.ts when the request has `stream: true`.
 *
 * Sequence (decision D29):
 *   1. Pull the FIRST chunk from the adapter before sending anything. If the provider fails
 *      before producing output (429, 503, bad key, timeout), the error propagates as a normal
 *      JSON error with the right HTTP status, exactly as without streaming. Waiting costs
 *      nothing: the headers would carry no data before the first chunk anyway.
 *   2. Send 200 + text/event-stream, then `data: <chat.completion.chunk>` events:
 *        first:  delta {role: "assistant", content: <first text or "">}
 *        then:   delta {content: <text>} per piece
 *        last:   delta {} with finish_reason
 *      then `data: [DONE]`. All chunks share one id, created and model.
 *   3. Provider failure after (1): one `data: {"error": {...}}` event (the usual OpenAI error
 *      shape; the OpenAI SDK raises it), then close WITHOUT [DONE], so a truncated answer can
 *      never look complete.
 *   4. Client disconnect: the upstream signal aborts the provider request (upstreamSignal), the
 *      adapter throws the abort, and nothing more is written.
 *
 * Timing: `ttfbMs` = request arrival -> first byte written; `totalMs` = arrival -> end. Kept on
 * request.timing (logged now; written to request_logs in Unit 1.7).
 */
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { ResolvedModel } from "../config/models.js";
import { errorResponseBody, isGatewayError } from "../core/errors.js";
import type { StreamChunk } from "../core/types.js";
import { finishRecord } from "../logging/request-hooks.js";
import { toOpenAIFinish } from "./openai-format.js";

export interface ChunkFrame {
  id: string;
  created: number;
  model: string;
}

/** One OpenAI chat.completion.chunk. */
export function chunkJson(
  frame: ChunkFrame,
  delta: { role?: "assistant"; content?: string },
  finishReason: string | null,
): string {
  return JSON.stringify({
    id: frame.id,
    object: "chat.completion.chunk",
    created: frame.created,
    model: frame.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
}

/** Writes one SSE event, waiting if the socket is congested (or until it closes). */
async function send(raw: ServerResponse, data: string): Promise<void> {
  if (raw.destroyed) return;
  if (!raw.write(`data: ${data}\n\n`)) {
    await new Promise<void>((resolve) => {
      raw.once("drain", resolve);
      raw.once("close", resolve);
    });
  }
}

export async function streamToClient(opts: {
  req: FastifyRequest;
  reply: FastifyReply;
  chunks: AsyncIterator<StreamChunk>;
  target: ResolvedModel;
  clientGone: () => boolean;
}): Promise<void> {
  const { req, reply, chunks, target, clientGone } = opts;

  // (1) First chunk before any byte goes out: errors here are thrown to the normal handler.
  const first = await chunks.next();
  if (first.done === true) throw new Error(`${target.provider} adapter ended without "done"`);

  // (2) From here on we own the raw response.
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    ...(reply.getHeaders() as Record<string, string>), // e.g. x-request-id set by earlier hooks
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no", // tell proxies (nginx) not to buffer the stream
  });

  // Chunks carry the resolved model id. The model that actually answered (it can differ, e.g.
  // a Gemini redirect) is only known at the end; it goes to the log, like the non-stream body.
  const frame: ChunkFrame = {
    id: `chatcmpl-${randomUUID()}`,
    created: Math.floor(Date.now() / 1000),
    model: target.id,
  };
  const timing = req.timing;
  let finish: StreamChunk | undefined;
  let gone = false;

  try {
    let chunk: StreamChunk = first.value;
    // The first event announces the role, carrying the first text if there is one.
    await send(
      raw,
      chunkJson(
        frame,
        { role: "assistant", content: chunk.type === "delta" ? chunk.text : "" },
        null,
      ),
    );
    timing.ttfbMs = performance.now() - timing.startMs;

    while (chunk.type !== "done") {
      const next = await chunks.next();
      if (next.done === true) throw new Error(`${target.provider} adapter ended without "done"`);
      chunk = next.value;
      if (chunk.type === "delta") await send(raw, chunkJson(frame, { content: chunk.text }, null));
    }
    finish = chunk;
    await send(raw, chunkJson(frame, {}, toOpenAIFinish(chunk.finishReason)));
    await send(raw, "[DONE]");
  } catch (err) {
    if (clientGone()) {
      gone = true;
      req.log.info({ provider: target.provider }, "client disconnected mid-stream");
    } else {
      if (req.record) req.record.errorType = isGatewayError(err) ? err.type : "internal_error";
      // (3) In-band error, then close without [DONE].
      const body = isGatewayError(err)
        ? err.toResponseBody()
        : errorResponseBody("internal_error", "internal server error");
      if (!isGatewayError(err)) req.log.error({ err }, "unhandled error mid-stream");
      await send(raw, JSON.stringify(body));
    }
  } finally {
    timing.totalMs = performance.now() - timing.startMs;
    if (!raw.destroyed) raw.end();
    // Hijacked replies may skip onResponse, so the request log is finished here. The status is
    // what the client got: 200 (headers were sent), or 499 if it hung up.
    finishRecord(req, gone ? 499 : 200);
    req.log.info(
      {
        provider: target.provider,
        model: target.id,
        answeringModel: finish?.type === "done" ? finish.model : null,
        finishReason: finish?.type === "done" ? finish.finishReason : null,
        ttfbMs: timing.ttfbMs,
        totalMs: timing.totalMs,
      },
      "stream finished",
    );
  }
}
