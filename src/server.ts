import { randomUUID } from "node:crypto";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import { registerAuth } from "./auth/hook.js";
import type { KeyStore } from "./auth/key-store.js";
import type { GatewayConfig } from "./config/models.js";
import { errorResponseBody, isGatewayError } from "./core/errors.js";
import { type LineSink, redactingStream } from "./logging/redact.js";
import { registerRequestLog, type RequestLogOptions } from "./logging/request-hooks.js";
import { type AdapterRegistry, registerChatCompletions } from "./routes/chat-completions.js";
import { registerModels } from "./routes/models.js";
import { registerTiming } from "./routes/timing.js";

export interface ServerOptions {
  /** Validated config/models.yaml (src/index.ts loads it; tests pass their own). */
  config: GatewayConfig;
  /** One adapter per provider used in the config (src/index.ts builds the real ones). */
  adapters: AdapterRegistry;
  /** Where client API keys are checked (PgKeyStore in production, in-memory in tests). */
  keyStore: KeyStore;
  /**
   * Logging, off when absent (tests). Every line is scrubbed of `secrets` (the provider keys)
   * and of anything key-shaped before reaching `destination` (src/logging/redact.ts).
   */
  logging?: { destination: LineSink; secrets: readonly (string | undefined)[]; level?: string };
  /** request_logs rows: background writer + price table. Off when absent (most tests). */
  requestLog?: RequestLogOptions;
}

/**
 * Builds the Fastify app without starting to listen.
 *
 * Why a factory: tests call buildServer() and use app.inject() to send in-process
 * requests (no open port, no network), and src/index.ts calls it to run the real server.
 * Everything it depends on (config, adapters, key store, log destination) is passed in, so
 * tests can supply fakes without files, database or network.
 *
 * Fails fast if the config routes to a provider that has no adapter.
 */
export function buildServer(opts: ServerOptions): FastifyInstance {
  for (const m of opts.config.models) {
    if (!opts.adapters[m.provider]) {
      throw new Error(`no adapter for provider "${m.provider}" (used by model ${m.id})`);
    }
  }
  const app = Fastify({
    logger: opts.logging
      ? {
          level: opts.logging.level ?? "info",
          stream: redactingStream(opts.logging.destination, opts.logging.secrets),
          // Field-level masking too; the stream filter above is the catch-all.
          redact: ["req.headers.authorization", "headers.authorization"],
        }
      : false,
    // UUID request ids: the same id is the request_logs primary key, the x-request-id header,
    // and the reqId on every server log line, so one request can be traced across all three.
    genReqId: () => randomUUID(),
  });

  // The API is JSON only. Fastify also parses text/plain by default; removing that parser
  // makes any non-JSON body a clear 415 instead of a confusing "body must be an object" 400.
  app.removeContentTypeParser("text/plain");

  // Arrival time first, so TTFB and total include auth and validation (src/routes/timing.ts).
  registerTiming(app);

  // request_logs rows for POST /v1/chat/completions. Before auth, so 401s are logged too.
  registerRequestLog(app, opts.requestLog);

  // Client API keys on every /v1/* route (src/auth/hook.ts). Registered before the routes.
  registerAuth(app, opts.keyStore);

  // Liveness only: says the process is up. It does not check providers or Postgres. No auth.
  // With request logging on, it also reports the log writer's counters: that is where failed
  // log writes are counted (e.g. while Postgres is down).
  const writer = opts.requestLog?.writer;
  app.get("/health", () =>
    writer ? { status: "ok", log_writes: writer.stats() } : { status: "ok" },
  );

  registerModels(app, opts.config);
  registerChatCompletions(app, opts.config, opts.adapters);

  /**
   * Every error leaves the gateway as an OpenAI-style body ({error:{message,type,code,param}}):
   *   - GatewayError: its own status and body (thrown by validation now, adapters later).
   *   - Fastify's own 4xx (malformed JSON 400, wrong content type 415, body too large 413):
   *     invalid_request with Fastify's status and message. These messages describe the request,
   *     not our internals, so they are safe to show.
   *   - Anything else is a bug: 500 internal_error with a generic message. The detail goes to
   *     the server log only, because it can contain internals (stack, paths, upstream bodies).
   */
  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (isGatewayError(err)) {
      if (req.record) req.record.errorType = err.type;
      return reply.code(err.httpStatus).send(err.toResponseBody());
    }
    const status = err.statusCode;
    if (status !== undefined && status >= 400 && status < 500) {
      if (req.record) req.record.errorType = "invalid_request";
      return reply.code(status).send(errorResponseBody("invalid_request", err.message));
    }
    if (req.record) req.record.errorType = "internal_error";
    req.log.error({ err }, "unhandled error");
    return reply.code(500).send(errorResponseBody("internal_error", "internal server error"));
  });

  app.setNotFoundHandler((req, reply) => {
    return reply
      .code(404)
      .send(errorResponseBody("invalid_request", `unknown route: ${req.method} ${req.url}`));
  });

  return app;
}
