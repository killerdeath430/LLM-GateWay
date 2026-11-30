/**
 * The one HTTP call path every provider adapter uses, and the one place where HTTP-level
 * failures become the gateway's error types (src/core/errors.ts).
 *
 * Callers: src/providers/{groq,gemini,ollama}.ts: postJson for complete() (Unit 1.3),
 * openStream + parseJsonEvent / ndjsonObjects for stream() (Unit 1.6). Both paths share the
 * same error mapping, so a 429 is a 429 whether or not the client asked to stream.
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
import { parseNDJSON, StreamParseError } from "../lib/stream-parsers.js";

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

/**
 * Starts a streaming POST and returns its body as byte chunks once the provider answered 2xx.
 *   - fetch failure or non-2xx before the body: the same GatewayErrors as postJson, so the route
 *     can still answer with a normal JSON error and the right status.
 *   - failure while reading the body (timeout, connection cut): mapped by mapFetchFailure, so a
 *     mid-stream timeout is provider_timeout and a client disconnect is rethrown unchanged.
 */
export async function openStream(opts: PostJsonOptions): Promise<AsyncIterable<Uint8Array>> {
  let res: Response;
  try {
    res = await fetch(opts.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...opts.headers },
      body: JSON.stringify(opts.body),
      signal: opts.signal,
    });
  } catch (err) {
    mapFetchFailure(err, opts.signal, opts.provider);
  }
  if (res.status < 200 || res.status > 299) {
    let text = "";
    try {
      text = await res.text();
    } catch (err) {
      mapFetchFailure(err, opts.signal, opts.provider);
    }
    throw httpError(res.status, text, opts);
  }
  if (!res.body) throw badResponse(opts.provider, "an empty stream");
  return guardBody(res.body as AsyncIterable<Uint8Array>, opts.signal, opts.provider);
}

async function* guardBody(
  body: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
  provider: ProviderName,
): AsyncGenerator<Uint8Array> {
  try {
    yield* body;
  } catch (err) {
    mapFetchFailure(err, signal, provider);
  }
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/** Parses one SSE `data:` payload as a JSON object, or throws provider_bad_response. */
export function parseJsonEvent(provider: ProviderName, data: string): Record<string, unknown> {
  let x: unknown;
  try {
    x = JSON.parse(data);
  } catch {
    throw badResponse(provider, "a stream event that is not JSON");
  }
  if (!isRecord(x)) throw badResponse(provider, "a stream event that is not an object");
  return x;
}

/** NDJSON objects from a byte stream; unparseable lines become provider_bad_response. */
export async function* ndjsonObjects(
  provider: ProviderName,
  body: AsyncIterable<Uint8Array>,
): AsyncGenerator<Record<string, unknown>> {
  try {
    for await (const x of parseNDJSON(body)) {
      if (!isRecord(x)) throw badResponse(provider, "a stream line that is not an object");
      yield x;
    }
  } catch (err) {
    if (err instanceof StreamParseError)
      throw badResponse(provider, "a stream line that is not JSON");
    throw err;
  }
}

/**
 * An error reported inside an already-started stream (e.g. {"error": {...}} as an event): the
 * provider failed while generating. The message is redacted and truncated like httpError's.
 */
export function streamError(
  provider: ProviderName,
  error: unknown,
  secrets: readonly (string | undefined)[],
): GatewayError {
  const raw =
    typeof error === "string"
      ? error
      : isRecord(error) && typeof error.message === "string"
        ? error.message
        : "";
  let detail = redactSecrets(raw, secrets).replace(/\s+/g, " ").trim();
  if (detail.length > MAX_MESSAGE) detail = `${detail.slice(0, MAX_MESSAGE)}...`;
  return new GatewayError(
    "provider_unavailable",
    `${provider} failed mid-stream${detail ? `: ${detail}` : ""}`,
    { provider },
  );
}
