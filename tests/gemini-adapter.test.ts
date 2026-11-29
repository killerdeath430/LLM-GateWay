/** GeminiAdapter against a mocked fetch. Bodies follow shapes observed in Units 0.3/0.4. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderAdapter } from "../src/core/adapter.js";
import { GatewayError } from "../src/core/errors.js";
import type { ChatRequest } from "../src/core/types.js";
import { GeminiAdapter } from "../src/providers/gemini.js";
import { hangUntilAbort, jsonResponse, mockFetch, textResponse } from "./helpers/fetch-mock.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

// No AIza prefix on purpose: the real key has none, so redaction must match the exact value.
const KEY = "GEMINI-TEST-KEY-456";
const adapter = new GeminiAdapter({ apiKey: KEY });
const signal = () => new AbortController().signal;
const req: ChatRequest = {
  requestedModel: "smart",
  provider: "gemini",
  providerModel: "gemini-3.1-flash-lite",
  messages: [
    { role: "system", content: "be brief" },
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
    { role: "system", content: "answer in English" },
    { role: "user", content: "how are you?" },
  ],
  temperature: 0.2,
  topP: 0.9,
  maxTokens: 64,
  stop: ["END"],
};
const bare: ChatRequest = {
  requestedModel: "smart",
  provider: "gemini",
  providerModel: "gemini-3.1-flash-lite",
  messages: [{ role: "user", content: "hi" }],
};

const success = {
  candidates: [
    {
      content: {
        role: "model",
        parts: [
          { text: "thinking about it", thought: true },
          { text: "Fine, " },
          { text: "thanks.", thoughtSignature: "EqkBCqYB..." },
        ],
      },
      finishReason: "STOP",
      index: 0,
    },
  ],
  usageMetadata: {
    promptTokenCount: 17,
    candidatesTokenCount: 5,
    thoughtsTokenCount: 9,
    totalTokenCount: 31,
  },
  modelVersion: "gemini-3.1-flash-lite",
  responseId: "abc",
};

async function failure(p: Promise<unknown>): Promise<GatewayError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(GatewayError);
  return e as GatewayError;
}

describe("GeminiAdapter request translation", () => {
  it("moves system messages to systemInstruction, renames assistant to model, maps settings", async () => {
    const calls = mockFetch(() => jsonResponse(200, success));
    await adapter.complete(req, signal());
    const [c] = calls;
    expect(c?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent",
    );
    expect(c?.url).not.toContain(KEY);
    expect(c?.headers["x-goog-api-key"]).toBe(KEY);
    expect(c?.body).toEqual({
      systemInstruction: { parts: [{ text: "be brief\n\nanswer in English" }] },
      contents: [
        { role: "user", parts: [{ text: "hi" }] },
        { role: "model", parts: [{ text: "hello" }] },
        { role: "user", parts: [{ text: "how are you?" }] },
      ],
      generationConfig: {
        temperature: 0.2,
        topP: 0.9,
        maxOutputTokens: 64,
        stopSequences: ["END"],
      },
    });
  });

  it("omits systemInstruction and generationConfig when there is nothing to send", async () => {
    const calls = mockFetch(() => jsonResponse(200, success));
    await adapter.complete(bare, signal());
    expect(calls[0]?.body).toEqual({ contents: [{ role: "user", parts: [{ text: "hi" }] }] });
  });

  it("rejects a conversation with only system messages, without calling Gemini", async () => {
    const calls = mockFetch(() => jsonResponse(200, success));
    const e = await failure(
      adapter.complete({ ...bare, messages: [{ role: "system", content: "x" }] }, signal()),
    );
    expect([e.type, e.httpStatus, e.param]).toEqual(["invalid_request", 400, "messages"]);
    expect(calls).toHaveLength(0);
  });
});

describe("GeminiAdapter response normalization", () => {
  it("joins answer parts, skips thoughts, counts thoughts as output, reports modelVersion", async () => {
    mockFetch(() => jsonResponse(200, success));
    expect(await adapter.complete(req, signal())).toEqual({
      model: "gemini-3.1-flash-lite",
      content: "Fine, thanks.",
      finishReason: "stop",
      usage: { inputTokens: 17, outputTokens: 14, reasoningTokens: 9 },
    });
  });

  it("reports the model that answered, even when it differs from the request", async () => {
    mockFetch(() => jsonResponse(200, { ...success, modelVersion: "gemini-3.6-flash" }));
    expect((await adapter.complete(req, signal())).model).toBe("gemini-3.6-flash");
  });

  it("treats missing parts and counts as an empty answer, not an error", async () => {
    mockFetch(() =>
      jsonResponse(200, {
        candidates: [{ content: { role: "model" }, finishReason: "MAX_TOKENS" }],
        usageMetadata: { promptTokenCount: 17, thoughtsTokenCount: 64 },
      }),
    );
    expect(await adapter.complete(req, signal())).toEqual({
      model: "gemini-3.1-flash-lite",
      content: "",
      finishReason: "length",
      usage: { inputTokens: 17, outputTokens: 64, reasoningTokens: 64 },
    });
  });

  it.each([
    ["SAFETY", "content_filter"],
    ["RECITATION", "content_filter"],
    ["PROHIBITED_CONTENT", "content_filter"],
    ["OTHER", "other"],
    [undefined, "other"],
  ])("maps finishReason %s to %s, and missing usage to null", async (reason, expected) => {
    mockFetch(() =>
      jsonResponse(200, { candidates: [{ content: { parts: [] }, finishReason: reason }] }),
    );
    const res = await adapter.complete(req, signal());
    expect([res.finishReason, res.usage]).toEqual([expected, null]);
  });

  it("maps a blocked prompt to invalid_request", async () => {
    mockFetch(() =>
      jsonResponse(200, { promptFeedback: { blockReason: "SAFETY" }, usageMetadata: {} }),
    );
    const e = await failure(adapter.complete(req, signal()));
    expect([e.type, e.httpStatus, e.message]).toEqual([
      "invalid_request",
      400,
      "gemini blocked the prompt (SAFETY)",
    ]);
  });
});

describe("GeminiAdapter errors", () => {
  const apiKeyInvalid = {
    error: {
      code: 400,
      message: "API key not valid. Please pass a valid API key.",
      status: "INVALID_ARGUMENT",
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }],
    },
  };

  it.each([
    ["bad key (400 API_KEY_INVALID)", 400, apiKeyInvalid, "auth_error", 502],
    [
      "bad argument",
      400,
      { error: { code: 400, message: "Invalid value at 'contents'", status: "INVALID_ARGUMENT" } },
      "invalid_request",
      400,
    ],
    [
      "permission denied",
      403,
      { error: { code: 403, message: "denied", status: "PERMISSION_DENIED" } },
      "auth_error",
      502,
    ],
    [
      "model not available",
      404,
      {
        error: {
          code: 404,
          message: "This model is no longer available to new users",
          status: "NOT_FOUND",
        },
      },
      "provider_unavailable",
      503,
    ],
    [
      "rate limited",
      429,
      { error: { code: 429, message: "Resource exhausted", status: "RESOURCE_EXHAUSTED" } },
      "provider_rate_limited",
      429,
    ],
    [
      "high demand",
      503,
      {
        error: {
          code: 503,
          message: "This model is currently experiencing high demand",
          status: "UNAVAILABLE",
        },
      },
      "provider_unavailable",
      503,
    ],
    [
      "internal",
      500,
      { error: { code: 500, message: "Internal error", status: "INTERNAL" } },
      "provider_unavailable",
      503,
    ],
  ])("maps %s", async (_name, status, body, type, clientStatus) => {
    mockFetch(() => jsonResponse(status, body));
    const e = await failure(adapter.complete(req, signal()));
    expect([e.type, e.httpStatus, e.provider, e.upstreamStatus]).toEqual([
      type,
      clientStatus,
      "gemini",
      status,
    ]);
  });

  it.each([
    ["non-JSON body", textResponse(200, "<html>")],
    ["no candidates, no block reason", jsonResponse(200, { candidates: [] })],
    ["candidate not an object", jsonResponse(200, { candidates: ["x"] })],
    ["array body", jsonResponse(200, [])],
  ])("maps a malformed 2xx (%s) to provider_bad_response", async (_name, response) => {
    mockFetch(() => response);
    const e = await failure(adapter.complete(req, signal()));
    expect([e.type, e.httpStatus]).toEqual(["provider_bad_response", 502]);
  });

  it("maps a timeout to provider_timeout", async () => {
    mockFetch((_c, s) => hangUntilAbort(s));
    const e = await failure(adapter.complete(req, AbortSignal.timeout(20)));
    expect(e.type).toBe("provider_timeout");
  });

  it("stops quietly on client disconnect (no GatewayError)", async () => {
    mockFetch((_c, s) => hangUntilAbort(s));
    const ac = new AbortController();
    const p = adapter.complete(req, ac.signal).catch((e: unknown) => e);
    ac.abort();
    expect(await p).not.toBeInstanceOf(GatewayError);
  });

  it("refuses to call Gemini without a key", async () => {
    const calls = mockFetch(() => jsonResponse(200, success));
    const e = await failure(new GeminiAdapter({ apiKey: undefined }).complete(req, signal()));
    expect([e.type, e.httpStatus]).toEqual(["auth_error", 502]);
    expect(calls).toHaveLength(0);
  });

  it("never puts the key in an error message, even without a recognizable prefix", async () => {
    mockFetch(() => jsonResponse(400, { error: { message: `key ${KEY} rejected` } }));
    const e = await failure(adapter.complete(req, signal()));
    expect(e.message).not.toContain(KEY);
    expect(e.message).toContain("***");
  });

  it("stream() is not implemented until Unit 1.6", async () => {
    const viaInterface: ProviderAdapter = adapter;
    const e = await failure(viaInterface.stream(req, signal())[Symbol.asyncIterator]().next());
    expect(e.type).toBe("internal_error");
  });
});
