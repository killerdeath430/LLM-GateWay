/**
 * GroqAdapter.stream() against mocked SSE. Event shapes are the ones seen in the real streams of
 * Unit 0.4 (reasoning deltas, usage twice, x_groq, a usage-only event with choices: []).
 * Every successful stream is run through collectChecked (the adapter contract checker).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderAdapter } from "../src/core/adapter.js";
import { GatewayError } from "../src/core/errors.js";
import type { ChatRequest } from "../src/core/types.js";
import { GroqAdapter } from "../src/providers/groq.js";
import { collectChecked } from "./helpers/adapter-contract.js";
import { charByChar, jsonResponse, mockFetch, streamingResponse } from "./helpers/fetch-mock.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const KEY = "GROQ-STREAM-KEY-123";
const adapter: ProviderAdapter = new GroqAdapter({ apiKey: KEY });
const req: ChatRequest = {
  requestedModel: "fast",
  provider: "groq",
  providerModel: "openai/gpt-oss-20b",
  messages: [{ role: "user", content: "hi" }],
  maxTokens: 64,
};
const signal = () => new AbortController().signal;

const sse = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;
const chunk = (delta: object, finish: string | null = null) =>
  sse({ model: "openai/gpt-oss-20b", choices: [{ index: 0, delta, finish_reason: finish }] });
const usage = {
  prompt_tokens: 80,
  completion_tokens: 30,
  completion_tokens_details: { reasoning_tokens: 20 },
};

const happy = [
  chunk({ role: "assistant", content: "" }),
  chunk({ reasoning: "hidden thinking" }),
  chunk({ content: "Hel" }),
  chunk({ content: "lo" }),
  sse({
    model: "openai/gpt-oss-20b",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    x_groq: { usage },
  }),
  sse({ model: "openai/gpt-oss-20b", choices: [], usage }),
  "data: [DONE]\n\n",
];

async function failure(p: Promise<unknown>): Promise<GatewayError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(GatewayError);
  return e as GatewayError;
}

describe("GroqAdapter.stream", () => {
  it("yields visible text, skips reasoning, and ends with finish reason and usage", async () => {
    const calls = mockFetch((_c, s) => streamingResponse(happy, s));
    const { text, done } = await collectChecked(adapter.stream(req, signal()));
    expect(text).toBe("Hello");
    expect(done).toEqual({
      type: "done",
      model: "openai/gpt-oss-20b",
      finishReason: "stop",
      usage: { inputTokens: 80, outputTokens: 30, reasoningTokens: 20 },
    });
    expect(calls[0]?.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0]?.body).toMatchObject({
      model: "openai/gpt-oss-20b",
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 64,
    });
  });

  it("gives the same result when the bytes arrive one character at a time", async () => {
    mockFetch((_c, s) => streamingResponse(charByChar(happy.join("")), s));
    const { text, done } = await collectChecked(adapter.stream(req, signal()));
    expect([text, done.finishReason, done.usage?.outputTokens]).toEqual(["Hello", "stop", 30]);
  });

  it("maps finish_reason length (reasoning used the budget, no visible text)", async () => {
    mockFetch((_c, s) =>
      streamingResponse([chunk({ reasoning: "..." }), chunk({}, "length"), "data: [DONE]\n\n"], s),
    );
    const { text, done } = await collectChecked(adapter.stream(req, signal()));
    expect([text, done.finishReason, done.usage]).toEqual(["", "length", null]);
  });

  it("treats a stream without [DONE] as truncated: provider_bad_response", async () => {
    mockFetch((_c, s) => streamingResponse([chunk({ content: "partial" })], s));
    const e = await failure(collectChecked(adapter.stream(req, signal())));
    expect([e.type, e.message]).toEqual([
      "provider_bad_response",
      "groq returned a stream that ended without [DONE]",
    ]);
  });

  it("maps an error event inside the stream to provider_unavailable", async () => {
    mockFetch((_c, s) =>
      streamingResponse(
        [chunk({ content: "a" }), sse({ error: { message: "upstream overloaded" } })],
        s,
      ),
    );
    const e = await failure(collectChecked(adapter.stream(req, signal())));
    expect([e.type, e.message]).toEqual([
      "provider_unavailable",
      "groq failed mid-stream: upstream overloaded",
    ]);
  });

  it("maps a non-JSON event to provider_bad_response", async () => {
    mockFetch((_c, s) => streamingResponse(["data: {not json\n\n"], s));
    const e = await failure(collectChecked(adapter.stream(req, signal())));
    expect(e.type).toBe("provider_bad_response");
  });

  it("maps an HTTP error before the stream with the normal table (429)", async () => {
    mockFetch(() => jsonResponse(429, { error: { message: "Rate limit reached" } }));
    const e = await failure(adapter.stream(req, signal())[Symbol.asyncIterator]().next());
    expect([e.type, e.httpStatus]).toEqual(["provider_rate_limited", 429]);
  });

  it("maps a stall after the first token to provider_timeout", async () => {
    mockFetch((_c, s) => streamingResponse([chunk({ content: "a" }), { hang: true }], s));
    const seen: string[] = [];
    const run = (async () => {
      for await (const c of adapter.stream(req, AbortSignal.timeout(100))) {
        if (c.type === "delta") seen.push(c.text);
      }
    })();
    const e = await failure(run);
    expect(e.type).toBe("provider_timeout");
    expect(seen).toEqual(["a"]);
  });

  it("stops with the abort (not a GatewayError) when the client disconnects mid-stream", async () => {
    mockFetch((_c, s) => streamingResponse([chunk({ content: "a" }), { hang: true }], s));
    const ac = new AbortController();
    const run = (async () => {
      for await (const c of adapter.stream(req, ac.signal)) {
        if (c.type === "delta") ac.abort();
      }
    })();
    const e = await run.then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(e).not.toBeInstanceOf(GatewayError);
    expect((e as Error).name).toBe("AbortError");
  });

  it("refuses to stream without a key, without calling Groq", async () => {
    const calls = mockFetch((_c, s) => streamingResponse(happy, s));
    const noKey = new GroqAdapter({ apiKey: undefined });
    const e = await failure(noKey.stream(req, signal())[Symbol.asyncIterator]().next());
    expect([e.type, e.httpStatus]).toEqual(["auth_error", 502]);
    expect(calls).toHaveLength(0);
  });
});
