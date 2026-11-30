/**
 * Per-request timing marks, measured from when the request arrived at the gateway.
 *   startMs : performance.now() in the first onRequest hook (before auth, validation, provider)
 *   ttfbMs  : first byte of the answer written to the client (streams: the first SSE event;
 *             non-streaming: when the full JSON answer is ready, since it is sent in one piece)
 *   totalMs : response finished
 * Set by src/routes/chat-completions.ts and src/routes/sse.ts; read by request logging (1.7).
 */
import type { FastifyInstance } from "fastify";

export interface RequestTiming {
  startMs: number;
  ttfbMs: number | null;
  totalMs: number | null;
}

declare module "fastify" {
  interface FastifyRequest {
    timing: RequestTiming;
  }
}

/** Must be registered before any other onRequest hook, so startMs is the true arrival time. */
export function registerTiming(app: FastifyInstance): void {
  // Placeholder only: Fastify requires a declared slot, and the onRequest hook below replaces it
  // with a fresh object for every request (a shared object here would leak between requests).
  app.decorateRequest("timing", null as unknown as RequestTiming);
  app.addHook("onRequest", async (req) => {
    req.timing = { startMs: performance.now(), ttfbMs: null, totalMs: null };
    await Promise.resolve();
  });
  app.addHook("onResponse", async (req) => {
    req.timing.totalMs ??= performance.now() - req.timing.startMs;
    await Promise.resolve();
  });
}
