/**
 * GeminiAdapter.stream() against mocked SSE (streamGenerateContent?alt=sse). Shapes follow the
 * real stream seen in Unit 0.4: the final event carries an empty part with a thoughtSignature,
 * finishReason and usageMetadata.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderAdapter } from "../src/core/adapter.js";
import { GatewayError } from "../src/core/errors.js";
import type { ChatRequest } from "../src/core/types.js";
import { GeminiAdapter } from "../src/providers/gemini.js";
import { collectChecked } from "./helpers/adapter-contract.js";
import { charByChar, jsonResponse, mockFetch, streamingResponse } from "./helpers/fetch-mock.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const KEY = "GEMINI-STREAM-KEY-456";
const adapter: ProviderAdapter = new GeminiAdapter({ apiKey: KEY });
const req: ChatRequest = {
  requestedModel: "smart",
  provider: "gemini",
  providerModel: "gemini-3.1-flash-lite",
  messages: [
    { role: "system", content: "be brief" },
    { role: "user", content: "hi" },
  ],
};
const signal = () => new AbortController().signal;

const sse = (obj: unknown) => `data: ${JSON.stringify(obj)}\r\n\r\n`; // Gemini uses CRLF
const event = (parts: object[], extra: object = {}) =>
  sse({
    candidates: [{ content: { role: "model", parts }, ...extra }],
    modelVersion: "gemini-3.1-flash-lite",
  });

const happy = [
  event([{ text: "thinking", thought: true }]),
  event([{ text: "Hi " }]),
  event([{ text: "there." }]),
  sse({
    candidates: [
      {
        content: { role: "model", parts: [{ text: "", thoughtSignature: "EqkB..." }] },
        finishReason: "STOP",
      },
    ],
    usageMetadata: { promptTokenCount: 17, candidatesTokenCount: 4, thoughtsTokenCount: 6 },
    modelVersion: "gemini-3.1-flash-lite",
  }),
];

async function failure(p: Promise<unknown>): Promise<GatewayError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(GatewayError);
  return e as GatewayError;
}

describe("GeminiAdapter.stream", () => {
  it("yields answer text, skips thoughts and empty parts, ends with finish and usage", async () => {
    const calls = mockFetch((_c, s) => streamingResponse(happy, s));
    const { text, done } = await collectChecked(adapter.stream(req, signal()));
    expect(text).toBe("Hi there.");
    expect(done).toEqual({
      type: "done",
      model: "gemini-3.1-flash-lite",
      finishReason: "stop",
      usage: { inputTokens: 17, outputTokens: 10, reasoningTokens: 6 },
    });
    expect(calls[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:streamGenerateContent?alt=sse",
    );
    expect(calls[0]?.url).not.toContain(KEY);
    expect(calls[0]?.headers["x-goog-api-key"]).toBe(KEY);
    expect(calls[0]?.body).toMatchObject({ systemInstruction: { parts: [{ text: "be brief" }] } });
  });

  it("gives the same result one character at a time (CRLF split across chunks)", async () => {
    mockFetch((_c, s) => streamingResponse(charByChar(happy.join("")), s));
    const { text, done } = await collectChecked(adapter.stream(req, signal()));
    expect([text, done.finishReason]).toEqual(["Hi there.", "stop"]);
  });

  it("maps MAX_TOKENS to length", async () => {
    mockFetch((_c, s) =>
      streamingResponse([event([{ text: "cut" }], { finishReason: "MAX_TOKENS" })], s),
    );
    const { done } = await collectChecked(adapter.stream(req, signal()));
    expect(done.finishReason).toBe("length");
  });

  it("treats a stream without any finishReason as truncated", async () => {
    mockFetch((_c, s) => streamingResponse([event([{ text: "partial" }])], s));
    const e = await failure(collectChecked(adapter.stream(req, signal())));
    expect([e.type, e.message]).toEqual([
      "provider_bad_response",
      "gemini returned a stream that ended without a finishReason",
    ]);
  });

  it("maps a blocked prompt to invalid_request", async () => {
    mockFetch((_c, s) =>
      streamingResponse([sse({ promptFeedback: { blockReason: "SAFETY" } })], s),
    );
    const e = await failure(collectChecked(adapter.stream(req, signal())));
    expect([e.type, e.httpStatus]).toEqual(["invalid_request", 400]);
  });

  it("maps an error event to provider_unavailable", async () => {
    mockFetch((_c, s) =>
      streamingResponse(
        [sse({ error: { code: 503, message: "high demand", status: "UNAVAILABLE" } })],
        s,
      ),
    );
    const e = await failure(collectChecked(adapter.stream(req, signal())));
    expect([e.type, e.message]).toEqual([
      "provider_unavailable",
      "gemini failed mid-stream: high demand",
    ]);
  });

  it("maps HTTP 400 API_KEY_INVALID before the stream to auth_error (502)", async () => {
    mockFetch(() =>
      jsonResponse(400, {
        error: {
          code: 400,
          message: "API key not valid.",
          details: [{ reason: "API_KEY_INVALID" }],
        },
      }),
    );
    const e = await failure(adapter.stream(req, signal())[Symbol.asyncIterator]().next());
    expect([e.type, e.httpStatus]).toEqual(["auth_error", 502]);
  });

  it("rejects a system-only conversation without calling Gemini", async () => {
    const calls = mockFetch((_c, s) => streamingResponse(happy, s));
    const onlySystem = { ...req, messages: [{ role: "system" as const, content: "x" }] };
    const e = await failure(adapter.stream(onlySystem, signal())[Symbol.asyncIterator]().next());
    expect(e.type).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });

  it("maps a stall mid-stream to provider_timeout", async () => {
    mockFetch((_c, s) => streamingResponse([event([{ text: "a" }]), { hang: true }], s));
    const e = await failure(collectChecked(adapter.stream(req, AbortSignal.timeout(100))));
    expect(e.type).toBe("provider_timeout");
  });
});
