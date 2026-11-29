/**
 * The gateway's error taxonomy: every failure, from any provider, becomes exactly one of these
 * seven types. Phase 2 retries and failover will decide what to do from the type alone, so the
 * mapping must be exact and tested (tests/errors.test.ts).
 *
 * Who throws what:
 *   route validation (1.2)      -> invalid_request
 *   client key check (1.5)      -> auth_error (no provider)
 *   adapters (1.3, 1.6)         -> provider_* types, or auth_error with a provider when the
 *                                  gateway's own provider key is rejected
 *   anything unexpected         -> internal_error (the Fastify error handler wraps it)
 *
 * The same strings are allowed by the request_logs.error_type CHECK in migrations/001_init.sql.
 */
import type { ProviderName } from "./types.js";

export const ERROR_TYPES = [
  "invalid_request",
  "auth_error",
  "provider_rate_limited",
  "provider_unavailable",
  "provider_timeout",
  "provider_bad_response",
  "internal_error",
] as const;

export type ErrorType = (typeof ERROR_TYPES)[number];

/** HTTP status the gateway returns for each type (auth_error depends on whose auth failed). */
const STATUS: Record<Exclude<ErrorType, "auth_error">, number> = {
  invalid_request: 400,
  provider_rate_limited: 429,
  provider_unavailable: 503, // upstream 5xx, or upstream unreachable
  provider_timeout: 504,
  provider_bad_response: 502, // upstream answered, but with something we can't parse
  internal_error: 500,
};

export interface GatewayErrorOptions {
  /** Set when the failure came from (or concerns) a provider. */
  provider?: ProviderName;
  /** The provider's HTTP status, if it sent one. For logs; never decides our status alone. */
  upstreamStatus?: number;
  /** For invalid_request: the request field at fault, e.g. "messages[0].role". */
  param?: string;
  cause?: unknown;
}

/**
 * The only error type adapters and routes throw on purpose. `message` is shown to the client,
 * so it must never contain a provider key or the raw upstream body (adapters redact first).
 */
export class GatewayError extends Error {
  override name = "GatewayError";
  readonly type: ErrorType;
  readonly provider: ProviderName | null;
  readonly upstreamStatus: number | null;
  readonly param: string | null;

  constructor(type: ErrorType, message: string, opts: GatewayErrorOptions = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.type = type;
    this.provider = opts.provider ?? null;
    this.upstreamStatus = opts.upstreamStatus ?? null;
    this.param = opts.param ?? null;
  }

  /**
   * auth_error is 401 when the *client's* key is missing or wrong. When a provider rejects the
   * gateway's own key, it is 502: the client did nothing wrong, and a 401 would wrongly tell
   * them to fix their key.
   */
  get httpStatus(): number {
    if (this.type === "auth_error") return this.provider === null ? 401 : 502;
    return STATUS[this.type];
  }

  /** OpenAI-style error body, so OpenAI SDK clients surface the message normally. */
  toResponseBody(): ErrorResponseBody {
    return errorResponseBody(this.type, this.message, this.param);
  }
}

export interface ErrorResponseBody {
  error: { message: string; type: ErrorType; code: ErrorType; param: string | null };
}

/**
 * The single place the error body shape is built. Used by GatewayError and by the server's
 * error/not-found handlers for cases that carry a non-default status (404, 413, 415).
 */
export function errorResponseBody(
  type: ErrorType,
  message: string,
  param: string | null = null,
): ErrorResponseBody {
  return { error: { message, type, code: type, param } };
}

export function isGatewayError(x: unknown): x is GatewayError {
  return x instanceof GatewayError;
}
