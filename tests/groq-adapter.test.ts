/** GroqAdapter against a mocked fetch. Response bodies follow shapes observed in Unit 0.3/0.4. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderAdapter } from "../src/core/adapter.js";
import { GatewayError } from "../src/core/errors.js";
import type { ChatRequest } from "../src/core/types.js";
import { GroqAdapter } from "../src/providers/groq.js";
import { hangUntilAbort, jsonResponse, mockFetch, textResponse } from "./helpers/fetch-mock.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const KEY = "GROQ-TEST-KEY-789";
const adapter = new GroqAdapter({ apiKey: KEY });
const req: ChatRequest = {
  requestedModel: "fast",
  provider: "groq",
  providerModel: "openai/gpt-oss-20b",
  messages: [
    { role: "system", content: "be brief" },
    { role: "user", content: "hi" },
  ],
  temperature: 0,
  maxTokens: 64,
  stop: ["END"],
};
const signal = () => new AbortController().signal;

const success = {
  id: "chatcmpl-1",
  object: "chat.completion",
  model: "openai/gpt-oss-20b",
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "Hello!", reasoning: "hidden thinking" },
      finish_reason: "stop",
    },
  ],
  usage: {
    prompt_tokens: 80,
    completion_tokens: 30,
    completion_tokens_details: { reasoning_tokens: 22 },
    queue_time: 0.01,
  },
  x_groq: { id: "req_1" },
};

async function failure(p: Promise<unknown>): Promise<GatewayError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(GatewayError);
  return e as GatewayError;
}

describe("GroqAdapter.complete", () => {
  it("sends only the fields the client set, with the key only in a header", async () => {
    const calls = mockFetch(() => jsonResponse(200, success));
    await adapter.complete(req, signal());
    const [c] = calls;
    expect(c?.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(c?.url).not.toContain(KEY);
    expect(c?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(c?.body).toEqual({
      model: "openai/gpt-oss-20b",
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "hi" },
      ],
      stream: false,
      temperature: 0,
      max_tokens: 64,
      stop: ["END"],
    });
  });

  it("omits optional fields the client did not set", async () => {
    const calls = mockFetch(() => jsonResponse(200, success));
    const bare: ChatRequest = {
      requestedModel: req.requestedModel,
      provider: req.provider,
      providerModel: req.providerModel,
      messages: req.messages,
    };
    await adapter.complete(bare, signal());
    expect(Object.keys(calls[0]?.body as object).sort()).toEqual(["messages", "model", "stream"]);
  });

  it("normalizes the answer, drops hidden reasoning, and reads usage", async () => {
    mockFetch(() => jsonResponse(200, success));
    expect(await adapter.complete(req, signal())).toEqual({
      model: "openai/gpt-oss-20b",
      content: "Hello!",
      finishReason: "stop",
      usage: { inputTokens: 80, outputTokens: 30, reasoningTokens: 22 },
    });
  });

  it("returns an empty answer with finishReason length when reasoning used the budget", async () => {
    const body = structuredClone(success);
    Object.assign(body.choices[0] ?? {}, {
      message: { role: "assistant", content: null, reasoning: "still thinking" },
      finish_reason: "length",
    });
    mockFetch(() => jsonResponse(200, body));
    const res = await adapter.complete(req, signal());
    expect([res.content, res.finishReason]).toEqual(["", "length"]);
  });

  it("maps content_filter through, other reasons to other, and missing usage to null", async () => {
    const body = {
      ...success,
      usage: undefined,
      choices: [{ ...success.choices[0], finish_reason: "content_filter" }],
    };
    mockFetch(() => jsonResponse(200, body));
    const res = await adapter.complete(req, signal());
    expect([res.finishReason, res.usage]).toEqual(["content_filter", null]);

    const other = { ...success, choices: [{ ...success.choices[0], finish_reason: "tool_calls" }] };
    mockFetch(() => jsonResponse(200, other));
    expect((await adapter.complete(req, signal())).finishReason).toBe("other");
  });

  it.each([
    [
      400,
      { error: { message: "context too long", type: "invalid_request_error" } },
      "invalid_request",
      400,
    ],
    [
      401,
      { error: { message: "Invalid API Key", type: "invalid_request_error" } },
      "auth_error",
      502,
    ],
    [
      429,
      { error: { message: "Rate limit reached", type: "tokens" } },
      "provider_rate_limited",
      429,
    ],
    [500, { error: { message: "internal" } }, "provider_unavailable", 503],
    [503, { error: { message: "over capacity" } }, "provider_unavailable", 503],
  ])("maps HTTP %i to its error type", async (status, body, type, clientStatus) => {
    mockFetch(() => jsonResponse(status, body));
    const e = await failure(adapter.complete(req, signal()));
    expect([e.type, e.httpStatus, e.provider, e.upstreamStatus]).toEqual([
      type,
      clientStatus,
      "groq",
      status,
    ]);
  });

  it.each([
    ["non-JSON body", textResponse(200, "<html>")],
    ["no choices", jsonResponse(200, { model: "m", choices: [] })],
    ["non-string content", jsonResponse(200, { choices: [{ message: { content: 42 } }] })],
    ["array body", jsonResponse(200, [1])],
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

  it("refuses to call Groq without a key", async () => {
    const calls = mockFetch(() => jsonResponse(200, success));
    const e = await failure(new GroqAdapter({ apiKey: undefined }).complete(req, signal()));
    expect([e.type, e.httpStatus]).toEqual(["auth_error", 502]);
    expect(calls).toHaveLength(0);
  });

  it("never puts the key in an error message", async () => {
    mockFetch(() => jsonResponse(401, { error: { message: `key ${KEY} is invalid` } }));
    const e = await failure(adapter.complete(req, signal()));
    expect(e.message).not.toContain(KEY);
  });
});

describe("GroqAdapter.stream", () => {
  it("is not implemented until Unit 1.6", async () => {
    const viaInterface: ProviderAdapter = adapter; // how the route will call it
    const iter = viaInterface.stream(req, signal())[Symbol.asyncIterator]();
    const e = await failure(iter.next());
    expect(e.type).toBe("internal_error");
  });
});
