/**
 * One streaming call THROUGH the gateway (POST /v1/chat/completions, stream: true), measured
 * exactly like scripts/lib/direct-stream.ts measures a direct call, so the two can be compared:
 *   t0      immediately before fetch()
 *   ttfbMs  first byte of the response body
 *   ttftMs  first non-empty delta.content
 *   totalMs `data: [DONE]` received
 * Caller: scripts/overhead.ts (Unit 1.8).
 *
 * Never throws: every outcome is a StreamMeasurement.
 *   non-200 (gateway JSON error, e.g. 429/503) -> errorKind "http" with the gateway's message
 *   an in-band `data: {"error": ...}` event, or no [DONE] -> "bad_stream"
 *   timeout -> "timeout"; connection failure -> "network"
 *
 * The gateway sends no usage in streams (OpenAI default without stream_options), so token
 * fields are null here; the server's own row in request_logs has them (joined by requestId).
 */
import { parseSSE } from "../../src/lib/stream-parsers.js";
import type { ChatPrompt, ErrorKind, Provider, StreamMeasurement } from "./direct-stream.js";
import { redact } from "./direct-stream.js";

export interface GatewayConfig {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
}

export interface GatewayMeasurement extends StreamMeasurement {
  /** x-request-id: joins this call to its request_logs row. */
  requestId: string | null;
}

class BadStream extends Error {}

export async function streamGateway(
  provider: Provider,
  model: string,
  prompt: ChatPrompt,
  cfg: GatewayConfig,
): Promise<GatewayMeasurement> {
  let httpStatus: number | null = null;
  let ttfbMs: number | null = null;
  let ttftMs: number | null = null;
  let requestId: string | null = null;
  let answeringModel: string | null = null;
  let finishReason: string | null = null;
  let answerChars = 0;

  const t0 = performance.now();
  const since = () => performance.now() - t0;
  const done = (
    ok: boolean,
    errorKind: ErrorKind | null,
    errorMessage: string | null,
  ): GatewayMeasurement => ({
    provider,
    requestedModel: model,
    ok,
    httpStatus,
    errorKind,
    errorMessage: errorMessage === null ? null : redact(errorMessage, [cfg.apiKey]),
    ttfbMs,
    ttftMs,
    totalMs: since(),
    answeringModel,
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    finishReason,
    answerChars,
    requestId,
  });

  try {
    const res = await fetch(`${cfg.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model,
        messages: prompt.messages,
        max_tokens: prompt.maxTokens,
        temperature: prompt.temperature,
        stream: true,
      }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    httpStatus = res.status;
    requestId = res.headers.get("x-request-id");
    if (res.status !== 200 || res.body === null) {
      const text = await res.text();
      return done(false, "http", `HTTP ${String(res.status)}: ${text.slice(0, 500)}`);
    }

    const body = res.body;
    // Same first-byte mark as direct-stream.ts.
    async function* timed(): AsyncGenerator<Uint8Array> {
      for await (const chunk of body as AsyncIterable<Uint8Array>) {
        if (ttfbMs === null && chunk.byteLength > 0) ttfbMs = since();
        yield chunk;
      }
    }

    let sawDone = false;
    for await (const data of parseSSE(timed())) {
      if (data === "[DONE]") {
        sawDone = true;
        break;
      }
      const event = JSON.parse(data) as {
        error?: { message?: string };
        model?: string;
        choices?: { delta?: { content?: string }; finish_reason?: string | null }[];
      };
      if (event.error) throw new BadStream(`error event: ${event.error.message ?? "?"}`);
      if (typeof event.model === "string") answeringModel = event.model;
      const choice = event.choices?.[0];
      const text = choice?.delta?.content;
      if (typeof text === "string" && text.length > 0) {
        ttftMs ??= since();
        answerChars += text.length;
      }
      if (typeof choice?.finish_reason === "string") finishReason = choice.finish_reason;
    }
    if (!sawDone) throw new BadStream("stream ended without [DONE]");
    return done(true, null, null);
  } catch (err) {
    if (err instanceof BadStream) return done(false, "bad_stream", err.message);
    if (err instanceof SyntaxError)
      return done(false, "bad_stream", `invalid JSON: ${err.message}`);
    if (err instanceof Error && err.name === "TimeoutError") {
      return done(false, "timeout", `timed out after ${String(cfg.timeoutMs)} ms`);
    }
    if (err instanceof TypeError) return done(false, "network", err.message);
    return done(false, "unknown", err instanceof Error ? err.message : String(err));
  }
}
