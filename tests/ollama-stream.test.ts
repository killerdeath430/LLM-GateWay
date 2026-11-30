/** OllamaAdapter.stream() against mocked NDJSON (shapes seen in the real stream of Unit 0.4). */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderAdapter } from "../src/core/adapter.js";
import { GatewayError } from "../src/core/errors.js";
import type { ChatRequest } from "../src/core/types.js";
import { OllamaAdapter } from "../src/providers/ollama.js";
import { collectChecked } from "./helpers/adapter-contract.js";
import { charByChar, jsonResponse, mockFetch, streamingResponse } from "./helpers/fetch-mock.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const adapter: ProviderAdapter = new OllamaAdapter({ baseUrl: "http://ollama.test" });
const req: ChatRequest = {
  requestedModel: "local",
  provider: "ollama",
  providerModel: "qwen2.5-coder:7b",
  messages: [{ role: "user", content: "hi" }],
  temperature: 0,
};
const signal = () => new AbortController().signal;

const line = (obj: unknown) => `${JSON.stringify(obj)}\n`;
const piece = (content: string, extra: object = {}) =>
  line({
    model: "qwen2.5-coder:7b",
    message: { role: "assistant", content, ...extra },
    done: false,
  });
const final = (extra: object = {}) =>
  JSON.stringify({
    model: "qwen2.5-coder:7b",
    message: { role: "assistant", content: "" },
    done: true,
    done_reason: "stop",
    prompt_eval_count: 45,
    eval_count: 37,
    ...extra,
  }); // no trailing newline: Ollama ends the stream right after the last object

const happy = [piece("", { thinking: "hmm" }), piece("Yo"), piece("!"), final()];

async function failure(p: Promise<unknown>): Promise<GatewayError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(GatewayError);
  return e as GatewayError;
}

describe("OllamaAdapter.stream", () => {
  it("yields content pieces, skips thinking, ends with done_reason and counts", async () => {
    const calls = mockFetch((_c, s) => streamingResponse(happy, s));
    const { text, done } = await collectChecked(adapter.stream(req, signal()));
    expect(text).toBe("Yo!");
    expect(done).toEqual({
      type: "done",
      model: "qwen2.5-coder:7b",
      finishReason: "stop",
      usage: { inputTokens: 45, outputTokens: 37, reasoningTokens: null },
    });
    expect(calls[0]?.url).toBe("http://ollama.test/api/chat");
    expect(calls[0]?.body).toMatchObject({
      stream: true,
      keep_alive: "30m",
      options: { temperature: 0 },
    });
  });

  it("gives the same result one character at a time", async () => {
    mockFetch((_c, s) => streamingResponse(charByChar(happy.join("")), s));
    const { text } = await collectChecked(adapter.stream(req, signal()));
    expect(text).toBe("Yo!");
  });

  it("maps done_reason length", async () => {
    mockFetch((_c, s) => streamingResponse([piece("a"), final({ done_reason: "length" })], s));
    expect((await collectChecked(adapter.stream(req, signal()))).done.finishReason).toBe("length");
  });

  it("treats a stream without done:true as truncated", async () => {
    mockFetch((_c, s) => streamingResponse([piece("partial")], s));
    const e = await failure(collectChecked(adapter.stream(req, signal())));
    expect([e.type, e.message]).toEqual([
      "provider_bad_response",
      "ollama returned a stream that ended without done:true",
    ]);
  });

  it("maps an error line to provider_unavailable", async () => {
    mockFetch((_c, s) =>
      streamingResponse([piece("a"), line({ error: "llama runner terminated" })], s),
    );
    const e = await failure(collectChecked(adapter.stream(req, signal())));
    expect([e.type, e.message]).toEqual([
      "provider_unavailable",
      "ollama failed mid-stream: llama runner terminated",
    ]);
  });

  it("maps a non-JSON line to provider_bad_response", async () => {
    mockFetch((_c, s) => streamingResponse([piece("a"), "garbage\n"], s));
    const e = await failure(collectChecked(adapter.stream(req, signal())));
    expect(e.type).toBe("provider_bad_response");
  });

  it("maps an unknown model (HTTP 404 before the stream) to provider_unavailable", async () => {
    mockFetch(() => jsonResponse(404, { error: "model 'x' not found" }));
    const e = await failure(adapter.stream(req, signal())[Symbol.asyncIterator]().next());
    expect([e.type, e.httpStatus]).toEqual(["provider_unavailable", 503]);
  });

  it("maps an unreachable server to provider_unavailable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("fetch failed"))),
    );
    const e = await failure(adapter.stream(req, signal())[Symbol.asyncIterator]().next());
    expect([e.type, e.message]).toEqual(["provider_unavailable", "could not reach ollama"]);
  });

  it("maps a stall mid-stream to provider_timeout", async () => {
    mockFetch((_c, s) => streamingResponse([piece("a"), { hang: true }], s));
    const e = await failure(collectChecked(adapter.stream(req, AbortSignal.timeout(100))));
    expect(e.type).toBe("provider_timeout");
  });
});
