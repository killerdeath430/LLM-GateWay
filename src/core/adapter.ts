/**
 * The one interface every provider adapter implements (Gemini, Groq, Ollama: Units 1.3 and 1.6).
 * The route only ever talks to this interface, so adding or swapping a provider never changes
 * route code. Even Groq, which speaks OpenAI format natively, goes through an adapter.
 *
 * Contract (every adapter must follow it; tests/adapter-contract.test.ts shows it with a fake):
 *   1. Input is a validated ChatRequest; the adapter translates it to the provider's format.
 *   2. Output is a ChatResponse or StreamChunks; nothing provider-specific escapes.
 *   3. Failures are thrown as GatewayError with the right ErrorType. Raw upstream errors never
 *      escape, and messages are redacted (no provider keys, no full upstream bodies).
 *   4. `signal` cancels the upstream HTTP request. The caller combines client disconnect and the
 *      request timeout into one signal (AbortSignal.any). If it aborted because of the timeout
 *      (signal.reason is a "TimeoutError"), throw provider_timeout. If the client went away,
 *      just stop: there is nobody left to send an error to.
 *   5. stream() yields non-empty "delta" chunks, then exactly one "done" chunk, then ends. If the
 *      upstream stream ends without its own end marker, throw provider_bad_response instead of
 *      emitting "done": a truncated answer must not look complete.
 */
import type { ChatRequest, ChatResponse, ProviderName, StreamChunk } from "./types.js";

export interface ProviderAdapter {
  readonly provider: ProviderName;
  /** Non-streaming call: resolves with the full answer. */
  complete(req: ChatRequest, signal: AbortSignal): Promise<ChatResponse>;
  /** Streaming call: deltas as they arrive, then one "done". */
  stream(req: ChatRequest, signal: AbortSignal): AsyncIterable<StreamChunk>;
}
