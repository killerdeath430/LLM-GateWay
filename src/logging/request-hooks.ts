/**
 * One request_logs row per POST /v1/chat/completions, including rejected ones (400, 401).
 *
 * Lifecycle (decision D31):
 *   onRequest  : create request.record (request_id = request.id, a UUID) and send it back to the
 *                client as the x-request-id header, so a client can quote it when reporting.
 *                Registered BEFORE auth, so 401s are logged too.
 *   route      : fills in what it learns (model, messages, target, usage, upstream time), see
 *                src/routes/chat-completions.ts and src/routes/sse.ts.
 *   error hook : the server's error handler sets record.errorType.
 *   finish     : finishRecord() builds the row (src/logging/request-log.ts) and enqueues it on
 *                the LogWriter. Called from onResponse for normal replies and directly by the
 *                streaming code (hijacked replies, client disconnects). It runs once per request.
 *
 * Other routes (/v1/models, /health) are not logged: they do no model work.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PriceTable } from "../config/prices.js";
import type { LogWriter } from "./log-writer.js";
import { buildLogRow, type RequestRecord } from "./request-log.js";

export interface RequestLogOptions {
  writer: LogWriter;
  prices: PriceTable;
}

declare module "fastify" {
  interface FastifyRequest {
    /** Set for POST /v1/chat/completions only; null for other routes. */
    record: RequestRecord | null;
  }
}

/** Per-server options, so finishRecord can be called with just the request. */
const optionsByServer = new WeakMap<FastifyInstance, RequestLogOptions | undefined>();
/** Requests whose row was already enqueued (finishRecord can be reached twice). */
const finished = new WeakSet<FastifyRequest>();

export function isChatCompletion(req: FastifyRequest): boolean {
  return req.method === "POST" && req.url.split("?")[0] === "/v1/chat/completions";
}

/**
 * Registers the hooks. With `opts` undefined (tests without logging), records are still
 * collected but nothing is written.
 */
export function registerRequestLog(
  app: FastifyInstance,
  opts: RequestLogOptions | undefined,
): void {
  optionsByServer.set(app, opts);
  app.decorateRequest("record", null);

  app.addHook("onRequest", async (req, reply) => {
    if (!isChatCompletion(req)) return;
    req.record = {
      requestId: req.id,
      apiKeyId: null,
      requestedModel: null,
      stream: false,
      status: 0,
      errorType: null,
      target: null,
      answeringModel: null,
      usage: null,
      completed: false,
      answerChars: 0,
      messages: null,
      ttfbMs: null,
      totalMs: null,
      upstreamMs: null,
    };
    void reply.header("x-request-id", req.id);
    await Promise.resolve();
  });

  app.addHook("onResponse", async (req, reply) => {
    finishRecord(req, reply.statusCode);
    await Promise.resolve();
  });
}

/** Completes the record with the final status and timing, and enqueues its row (once). */
export function finishRecord(req: FastifyRequest, status: number): void {
  const rec = req.record;
  if (!rec || finished.has(req)) return;
  finished.add(req);

  rec.status = status;
  rec.apiKeyId = req.apiKeyId;
  rec.ttfbMs = req.timing.ttfbMs;
  rec.totalMs = req.timing.totalMs ?? performance.now() - req.timing.startMs;

  const opts = optionsByServer.get(req.server);
  if (!opts) return;
  try {
    opts.writer.enqueue(buildLogRow(rec, opts.prices));
  } catch (err) {
    // Building a row must never break a response either.
    req.log.error({ err }, "could not build request log row");
  }
}
