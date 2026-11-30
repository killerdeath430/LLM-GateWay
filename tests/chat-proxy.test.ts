/**
 * POST /v1/chat/completions connected to adapters (Unit 1.4b), using fake adapters (no network):
 * routing by alias, the request each adapter receives, the OpenAI response body, error statuses,
 * timeout and client disconnect.
 */
import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config/models.js";
import { GatewayError } from "../src/core/errors.js";
import { upstreamSignal } from "../src/routes/chat-completions.js";
import { toOpenAIFinish } from "../src/routes/openai-format.js";
import { buildServer } from "../src/server.js";
import { realConfig } from "./helpers/config.js";
import { answer, fakeAdapters, hang } from "./helpers/fake-adapters.js";
import { testAuth } from "./helpers/key-store.js";

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const user = [{ role: "user", content: "hi" }];

function setup(config = realConfig) {
  const fakes = fakeAdapters();
  const auth = testAuth();
  app = buildServer({ config, adapters: fakes.adapters, keyStore: auth.keyStore });
  const post = (body: object) =>
    (app as FastifyInstance).inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { "content-type": "application/json", ...auth.headers },
      payload: JSON.stringify(body),
    });
  return { ...fakes, post };
}

describe("routing", () => {
  it.each([
    ["fast", "groq", "openai/gpt-oss-20b"],
    ["smart", "gemini", "gemini-3.1-flash-lite"],
    ["local", "ollama", "qwen2.5-coder:7b"],
    ["gemini/gemini-3.1-flash-lite", "gemini", "gemini-3.1-flash-lite"],
  ])("model %s goes to the %s adapter as %s", async (model, provider, providerModel) => {
    const s = setup();
    const res = await s.post({ model, messages: user });
    expect(res.statusCode).toBe(200);
    const fake = s[provider as "groq" | "gemini" | "ollama"];
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({ requestedModel: model, provider, providerModel });
    const others = (["groq", "gemini", "ollama"] as const).filter((p) => p !== provider);
    for (const p of others) expect(s[p].calls).toHaveLength(0);
  });

  it("passes only the settings the client set, with stop normalized to an array", async () => {
    const s = setup();
    await s.post({ model: "fast", messages: user, temperature: 0, stop: "END" });
    await s.post({ model: "fast", messages: user });
    expect(s.groq.calls[0]).toEqual({
      requestedModel: "fast",
      provider: "groq",
      providerModel: "openai/gpt-oss-20b",
      messages: user,
      temperature: 0,
      stop: ["END"],
    });
    expect(Object.keys(s.groq.calls[1] ?? {}).sort()).toEqual([
      "messages",
      "provider",
      "providerModel",
      "requestedModel",
    ]);
  });
});

describe("OpenAI response body", () => {
  it("has the OpenAI shape, the answering model with its provider, and usage", async () => {
    const s = setup();
    s.groq.behaviour = answer({
      model: "openai/gpt-oss-20b",
      content: "Hello!",
      usage: { inputTokens: 80, outputTokens: 30, reasoningTokens: 22 },
    });
    const before = Math.floor(Date.now() / 1000);
    const res = await s.post({ model: "fast", messages: user });
    const body = res.json<Record<string, unknown>>();
    expect(body.id).toMatch(/^chatcmpl-[0-9a-f-]{36}$/);
    expect(body.created).toBeGreaterThanOrEqual(before);
    expect(body).toEqual({
      id: body.id,
      object: "chat.completion",
      created: body.created,
      model: "groq/openai/gpt-oss-20b",
      choices: [
        { index: 0, message: { role: "assistant", content: "Hello!" }, finish_reason: "stop" },
      ],
      usage: {
        prompt_tokens: 80,
        completion_tokens: 30,
        total_tokens: 110,
        completion_tokens_details: { reasoning_tokens: 22 },
      },
    });
  });

  it("reports the model the provider says answered, even if it was redirected", async () => {
    const s = setup();
    s.gemini.behaviour = answer({ model: "gemini-3.6-flash" });
    const res = await s.post({ model: "smart", messages: user });
    expect(res.json<{ model: string }>().model).toBe("gemini/gemini-3.6-flash");
  });

  it("omits usage when the provider reported none, and keeps an empty length answer", async () => {
    const s = setup();
    s.groq.behaviour = answer({ content: "", finishReason: "length", usage: null });
    const body = (await s.post({ model: "fast", messages: user })).json<Record<string, unknown>>();
    expect("usage" in body).toBe(false);
    expect(body.choices).toEqual([
      { index: 0, message: { role: "assistant", content: "" }, finish_reason: "length" },
    ]);
  });

  it("maps finish reasons to OpenAI's values", () => {
    expect(toOpenAIFinish("stop")).toBe("stop");
    expect(toOpenAIFinish("length")).toBe("length");
    expect(toOpenAIFinish("content_filter")).toBe("content_filter");
    expect(toOpenAIFinish("other")).toBe("stop");
  });
});

describe("errors from the provider side", () => {
  it.each([
    ["provider_rate_limited", 429],
    ["provider_unavailable", 503],
    ["provider_bad_response", 502],
    ["invalid_request", 400],
  ] as const)("an adapter %s becomes HTTP %i with an OpenAI error body", async (type, status) => {
    const s = setup();
    s.groq.behaviour = () =>
      Promise.reject(new GatewayError(type, `groq said ${type}`, { provider: "groq" }));
    const res = await s.post({ model: "fast", messages: user });
    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual({
      error: { message: `groq said ${type}`, type, code: type, param: null },
    });
  });

  it("a provider rejecting the gateway's key is 502, not 401", async () => {
    const s = setup();
    s.groq.behaviour = () =>
      Promise.reject(
        new GatewayError("auth_error", "groq returned HTTP 401", { provider: "groq" }),
      );
    expect((await s.post({ model: "fast", messages: user })).statusCode).toBe(502);
  });

  it("times out after the provider's configured timeout with 504", async () => {
    const fastTimeout = parseConfig(
      "version: 1\nproviders:\n  groq: { timeout_ms: 1000 }\nmodels:\n  - { provider: groq, model: m }\naliases:\n  fast: groq/m\n",
    );
    const s = setup(fastTimeout);
    s.groq.behaviour = hang;
    const started = Date.now();
    const res = await s.post({ model: "fast", messages: user });
    expect(res.statusCode).toBe(504);
    expect(res.json()).toMatchObject({ error: { type: "provider_timeout" } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  it("an unexpected adapter crash is a generic 500", async () => {
    const s = setup();
    s.groq.behaviour = () => Promise.reject(new Error("bug with secret detail"));
    const res = await s.post({ model: "fast", messages: user });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain("secret");
  });
});

describe("stream and startup checks", () => {
  it("stream: true still returns the temporary 501 and calls no adapter", async () => {
    const s = setup();
    const res = await s.post({ model: "fast", messages: user, stream: true });
    expect(res.statusCode).toBe(501);
    expect(res.json()).toMatchObject({ error: { type: "not_implemented", param: "stream" } });
    expect(s.groq.calls).toHaveLength(0);
  });

  it("buildServer refuses a config that routes to a provider with no adapter", () => {
    const { groq } = fakeAdapters();
    expect(() =>
      buildServer({ config: realConfig, adapters: { groq }, keyStore: testAuth().keyStore }),
    ).toThrow(/no adapter for provider "gemini"/);
  });
});

describe("upstreamSignal", () => {
  function fakeRes(writableFinished = false) {
    return Object.assign(new EventEmitter(), { writableFinished });
  }

  it("aborts with AbortError when the client disconnects mid-request", () => {
    const res = fakeRes();
    const u = upstreamSignal(res, 60_000);
    res.emit("close");
    expect(u.signal.aborted).toBe(true);
    expect((u.signal.reason as DOMException).name).toBe("AbortError");
    expect(u.clientGone()).toBe(true);
    u.done();
  });

  it("does not abort when the response closed after being fully written", () => {
    const res = fakeRes(true);
    const u = upstreamSignal(res, 60_000);
    res.emit("close");
    expect(u.signal.aborted).toBe(false);
    u.done();
  });

  it("aborts with TimeoutError after the timeout, and done() detaches the listener", async () => {
    const res = fakeRes();
    const u = upstreamSignal(res, 1000);
    await new Promise((r) => setTimeout(r, 1100));
    expect((u.signal.reason as DOMException).name).toBe("TimeoutError");
    expect(u.clientGone()).toBe(false);
    u.done();
    expect(res.listenerCount("close")).toBe(0);
  });
});
