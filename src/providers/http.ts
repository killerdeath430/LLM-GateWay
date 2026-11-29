/**
 * The one HTTP call path every provider adapter uses, and the one place where HTTP-level
 * failures become the gateway's error types (src/core/errors.ts).
 *
 * Callers: src/providers/{groq,gemini,ollama}.ts (Unit 1.3). Streaming (1.6) reuses the error
 * mapping (mapFetchFailure, httpError).
 *
 * Mapping (decision D21, tested in tests/providers-http.test.ts):
 *   HTTP 400/413/422        -> invalid_request        provider rejected the content
 *   HTTP 401/403            -> auth_error (502)       provider rejected the gateway's key
 *   HTTP 404                -> provider_unavailable   model/endpoint not available
 *   HTTP 408 / our timeout  -> provider_timeout
 *   HTTP 429                -> provider_rate_limited
 *   HTTP 5xx, network error -> provider_unavailable
 *   other non-2xx, non-JSON or unexpected 2xx body -> provider_bad_response
 *   client disconnect       -> not mapped: the abort is rethrown as-is (nobody to answer)
 *
 * What the client sees: "<provider> returned HTTP <status>: <provider's own error message>",
 * redacted and truncated. Never the raw body, never a key.
 */
import { type ErrorType, GatewayError } from "../core/errors.js";
import type { ProviderName } from "../core/types.js";

const MAX_MESSAGE = 200;

/** Masks exact key values and anything key-shaped (Gemini AIza..., Groq gsk_...). */
export function redactSecrets(s: string, secrets: readonly (string | undefined)[]): string {
  let out = s;
  for (const k of secrets) if (k) out = out.replaceAll(k, "***");
  return out.replace(/\b(AIza[\w-]{20,}|gsk_\w{20,})/g, "***");
}

export function statusToErrorType(status: number): ErrorType {
  if (status === 400 || status === 413 || status === 422) return "invalid_request";
  if (status === 401 || status === 403) return "auth_error";
  if (status === 404) return "provider_unavailable";
  if (status === 408) return "provider_timeout";
  if (status === 429) return "provider_rate_limited";
  if (status >= 500 && status <= 599) return "provider_unavailable";
  return "provider_bad_response";
}

/** Pulls the human-readable message out of the common error body shapes, or null. */
function extractMessage(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null; // not JSON (e.g. an HTML error page): show nothing rather than the raw body
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const err = (parsed as { error?: unknown }).error;
  if (typeof err === "string") return err; // Ollama: {"error": "..."}
  if (typeof err === "object" && err !== null) {
    const m = (err as { message?: unknown }).message; // OpenAI/Groq/Gemini: {"error": {"message"}}
    if (typeof m === "string") return m;
  }
  return null;
}

export interface HttpErrorContext {
  provider: ProviderName;
  secrets: readonly (string | undefined)[];
  /**
   * Provider-specific override, consulted before the status table. Example: Gemini reports an
   * invalid key as HTTP 400 with reason API_KEY_INVALID, which must be auth_error, not
   * invalid_request. Return undefined to fall back to the table.
   */
  classify?: (status: number, body: unknown) => ErrorType | undefined;
}

/** Builds the GatewayError for a non-2xx response. */
export function httpError(status: number, text: string, ctx: HttpErrorContext): GatewayError {
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // keep null: classify() still gets the status
  }
  const type = ctx.classify?.(status, body) ?? statusToErrorType(status);
  const raw = extractMessage(text);
  let detail = raw === null ? "" : redactSecrets(raw, ctx.secrets).replace(/\s+/g, " ").trim();
  if (detail.length > MAX_MESSAGE) detail = `${detail.slice(0, MAX_MESSAGE)}...`;
  const message = `${ctx.provider} returned HTTP ${String(status)}${detail ? `: ${detail}` : ""}`;
  return new GatewayError(type, message, { provider: ctx.provider, upstreamStatus: status });
}

/**
 * Maps a failure thrown by fetch() or by reading the body.
 *   - Aborted by our timeout (signal.reason is a TimeoutError) -> provider_timeout.
 *   - Aborted by the client going away -> rethrown unchanged (adapter contract rule 4).
 *   - TypeError ("fetch failed": refused connection, DNS, reset) -> provider_unavailable.
 *   - Anything else is unexpected and rethrown (the server turns it into a 500).
 */
export function mapFetchFailure(err: unknown, signal: AbortSignal, provider: ProviderName): never {
  if (signal.aborted) {
    const reason: unknown = signal.reason;
    if (reason instanceof DOMException && reason.name === "TimeoutError") {
      throw new GatewayError("provider_timeout", `${provider} did not respond in time`, {
        provider,
        cause: err,
      });
    }
    throw err;
  }
  if (err instanceof TypeError) {
    throw new GatewayError("provider_unavailable", `could not reach ${provider}`, {
      provider,
      cause: err,
    });
  }
  throw err;
}

export interface PostJsonOptions extends HttpErrorContext {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal;
}

/**
 * POSTs JSON and returns the parsed 2xx body. Every failure is a GatewayError, except a client
 * abort, which is rethrown. The caller still validates the body's shape (provider_bad_response).
 */
export async function postJson(opts: PostJsonOptions): Promise<unknown> {
  let status: number;
  let text: string;
  try {
    const res = await fetch(opts.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...opts.headers },
      body: JSON.stringify(opts.body),
      signal: opts.signal,
    });
    status = res.status;
    text = await res.text(); // inside the try: the body can also time out or be cut off
  } catch (err) {
    mapFetchFailure(err, opts.signal, opts.provider);
  }
  if (status < 200 || status > 299) throw httpError(status, text, opts);
  try {
    return JSON.parse(text);
  } catch {
    throw new GatewayError("provider_bad_response", `${opts.provider} returned a non-JSON body`, {
      provider: opts.provider,
      upstreamStatus: status,
    });
  }
}

/** Shorthand for "the 2xx body didn't have the shape we expected". */
export function badResponse(provider: ProviderName, what: string): GatewayError {
  return new GatewayError("provider_bad_response", `${provider} returned ${what}`, { provider });
}
