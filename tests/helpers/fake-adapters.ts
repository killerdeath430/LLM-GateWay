/**
 * Fake ProviderAdapters for server tests: no network. Each records the requests it received and
 * answers with whatever `behaviour` (complete) or `streamer` (stream) produces, or throws.
 */
import type { ProviderAdapter } from "../../src/core/adapter.js";
import { GatewayError } from "../../src/core/errors.js";
import type { ChatRequest, ChatResponse, ProviderName, StreamChunk } from "../../src/core/types.js";
import type { AdapterRegistry } from "../../src/routes/chat-completions.js";

export type Behaviour = (req: ChatRequest, signal: AbortSignal) => Promise<ChatResponse>;
export type Streamer = (req: ChatRequest, signal: AbortSignal) => AsyncIterable<StreamChunk>;

/** Default stream: "ok from <provider>" in two pieces, then done. */
export const okStream: Streamer = async function* (req) {
  await Promise.resolve();
  yield { type: "delta", text: "ok from " };
  yield { type: "delta", text: req.provider };
  yield {
    type: "done",
    model: req.providerModel,
    finishReason: "stop",
    usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: null },
  };
};

export class FakeAdapter implements ProviderAdapter {
  readonly calls: ChatRequest[] = [];
  public streamer: Streamer = okStream;
  constructor(
    readonly provider: ProviderName,
    public behaviour: Behaviour,
  ) {}

  complete(req: ChatRequest, signal: AbortSignal): Promise<ChatResponse> {
    this.calls.push(req);
    return this.behaviour(req, signal);
  }

  async *stream(req: ChatRequest, signal: AbortSignal): AsyncGenerator<StreamChunk> {
    this.calls.push(req);
    yield* this.streamer(req, signal);
  }
}

/** Answers "ok from <provider>" with fixed usage. */
export const answer =
  (overrides: Partial<ChatResponse> = {}): Behaviour =>
  (req) =>
    Promise.resolve({
      model: req.providerModel,
      content: `ok from ${req.provider}`,
      finishReason: "stop",
      usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: null },
      ...overrides,
    });

/** Waits until the signal aborts, then behaves like a real adapter (contract rule 4). */
export const hang: Behaviour = (_req, signal) =>
  new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => {
      const reason: unknown = signal.reason;
      if (reason instanceof DOMException && reason.name === "TimeoutError") {
        reject(new GatewayError("provider_timeout", "fake did not respond in time"));
      } else {
        reject(reason instanceof Error ? reason : new Error(String(reason)));
      }
    });
  });

export function fakeAdapters(): {
  adapters: AdapterRegistry;
  groq: FakeAdapter;
  gemini: FakeAdapter;
  ollama: FakeAdapter;
} {
  const groq = new FakeAdapter("groq", answer());
  const gemini = new FakeAdapter("gemini", answer());
  const ollama = new FakeAdapter("ollama", answer());
  return { adapters: { groq, gemini, ollama }, groq, gemini, ollama };
}
