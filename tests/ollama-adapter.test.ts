/** OllamaAdapter against a mocked fetch. Bodies follow shapes observed in Units 0.3/0.4. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderAdapter } from "../src/core/adapter.js";
import { GatewayError } from "../src/core/errors.js";
import type { ChatRequest } from "../src/core/types.js";
import { OllamaAdapter } from "../src/providers/ollama.js";
import { hangUntilAbort, jsonResponse, mockFetch, textResponse } from "./helpers/fetch-mock.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const adapter = new OllamaAdapter({ baseUrl: "http://ollama.test/" });
const signal = () => new AbortController().signal;
const req: ChatRequest = {
  requestedModel: "local",
  provider: "ollama",
  providerModel: "qwen2.5-coder:7b",
  messages: [
    { role: "system", content: "be brief" },
    { role: "user", content: "hi" },
  ],
  temperature: 0,
  topP: 0.5,
  maxTokens: 64,
  stop: ["END"],
};
const bare: ChatRequest = {
  requestedModel: "local",
  provider: "ollama",
  providerModel: "qwen2.5-coder:7b",
  messages: [{ role: "user", content: "hi" }],
};

const success = {
  model: "qwen2.5-coder:7b",
  created_at: "2026-11-27T23:47:25.6492187Z",
  message: { role: "assistant", content: "Hello!" },
  done: true,
  done_reason: "stop",
  total_duration: 20058268200,
  load_duration: 13869584700,
  prompt_eval_count: 45,
  eval_count: 37,
};

async function failure(p: Promise<unknown>): Promise<GatewayError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(GatewayError);
  return e as GatewayError;
}

describe("OllamaAdapter request translation", () => {
  it("sends messages as-is, settings under options, stream:false and keep_alive", async () => {
    const calls = mockFetch(() => jsonResponse(200, success));
    await adapter.complete(req, signal());
    expect(calls[0]?.url).toBe("http://ollama.test/api/chat"); // trailing slash in config handled
    expect(calls[0]?.body).toEqual({
      model: "qwen2.5-coder:7b",
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "hi" },
      ],
      stream: false,
      keep_alive: "30m",
      options: { temperature: 0, top_p: 0.5, num_predict: 64, stop: ["END"] },
    });
  });

  it("omits options when the client set none, and uses the default URL", async () => {
    const calls = mockFetch(() => jsonResponse(200, success));
    await new OllamaAdapter().complete(bare, signal());
    expect(calls[0]?.url).toBe("http://127.0.0.1:11434/api/chat");
    expect(calls[0]?.body).toEqual({
      model: "qwen2.5-coder:7b",
      messages: [{ role: "user", content: "hi" }],
      stream: false,
      keep_alive: "30m",
    });
  });
});

describe("OllamaAdapter response normalization", () => {
  it("returns content, finish reason, model and usage", async () => {
    mockFetch(() => jsonResponse(200, success));
    expect(await adapter.complete(req, signal())).toEqual({
      model: "qwen2.5-coder:7b",
      content: "Hello!",
      finishReason: "stop",
      usage: { inputTokens: 45, outputTokens: 37, reasoningTokens: null },
    });
  });

  it("drops a thinking field, maps length, and returns null usage when counts are missing", async () => {
    mockFetch(() =>
      jsonResponse(200, {
        model: "qwen2.5-coder:7b",
        message: { role: "assistant", content: "", thinking: "hidden" },
        done: true,
        done_reason: "length",
        eval_count: 64,
      }),
    );
    expect(await adapter.complete(req, signal())).toEqual({
      model: "qwen2.5-coder:7b",
      content: "",
      finishReason: "length",
      usage: null,
    });
  });

  it("maps an unexpected done_reason to other", async () => {
    mockFetch(() => jsonResponse(200, { ...success, done_reason: "unload" }));
    expect((await adapter.complete(req, signal())).finishReason).toBe("other");
  });
});

describe("OllamaAdapter errors", () => {
  it.each([
    ["unknown model", 404, { error: "model 'nope' not found" }, "provider_unavailable", 503],
    ["bad request", 400, { error: "invalid options" }, "invalid_request", 400],
    [
      "server error",
      500,
      { error: "llama runner process has terminated" },
      "provider_unavailable",
      503,
    ],
  ])("maps %s", async (_name, status, body, type, clientStatus) => {
    mockFetch(() => jsonResponse(status, body));
    const e = await failure(adapter.complete(req, signal()));
    expect([e.type, e.httpStatus, e.provider, e.upstreamStatus]).toEqual([
      type,
      clientStatus,
      "ollama",
      status,
    ]);
    expect(e.message).toContain(body.error);
  });

  it("maps an unreachable server to provider_unavailable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("fetch failed"))),
    );
    const e = await failure(adapter.complete(req, signal()));
    expect([e.type, e.message]).toEqual(["provider_unavailable", "could not reach ollama"]);
  });

  it.each([
    ["non-JSON body", textResponse(200, "oops")],
    ["done false", jsonResponse(200, { ...success, done: false })],
    ["no message", jsonResponse(200, { done: true, done_reason: "stop" })],
    ["non-string content", jsonResponse(200, { ...success, message: { content: 1 } })],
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

  it("stream() is not implemented until Unit 1.6", async () => {
    const viaInterface: ProviderAdapter = adapter;
    const e = await failure(viaInterface.stream(req, signal())[Symbol.asyncIterator]().next());
    expect(e.type).toBe("internal_error");
  });
});
