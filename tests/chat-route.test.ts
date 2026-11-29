/** POST /v1/chat/completions and the server's error handling, in-process via app.inject(). */
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { realConfig } from "./helpers/config.js";
import { fakeAdapters } from "./helpers/fake-adapters.js";

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

function post(payload: string | object, headers: Record<string, string> = {}) {
  app ??= buildServer({ config: realConfig, adapters: fakeAdapters().adapters });
  return app.inject({
    method: "POST",
    url: "/v1/chat/completions",
    headers: { "content-type": "application/json", ...headers },
    payload: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
}

const ok = { model: "fast", messages: [{ role: "user", content: "hi" }] };

describe("POST /v1/chat/completions", () => {
  it("answers a valid request through the resolved provider's adapter", async () => {
    const res = await post(ok);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ object: "chat.completion" });
  });

  it("returns 400 with an OpenAI-style body for an unsupported field", async () => {
    const res = await post({ ...ok, tools: [] });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: {
        message: "tools is not supported: tool calling is not supported by this gateway",
        type: "invalid_request",
        code: "invalid_request",
        param: "tools",
      },
    });
  });

  it("returns 400 for missing messages", async () => {
    const res = await post({ model: "fast" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { param: "messages", type: "invalid_request" } });
  });

  it("returns 400 invalid_request for malformed JSON", async () => {
    const res = await post('{"model": "fast", ');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { type: "invalid_request", param: null } });
  });

  it("returns 415 invalid_request for a non-JSON content type", async () => {
    const res = await post("hello", { "content-type": "text/plain" });
    expect(res.statusCode).toBe(415);
    expect(res.json()).toMatchObject({ error: { type: "invalid_request" } });
  });

  it("returns 400 when the body is missing", async () => {
    app = buildServer({ config: realConfig, adapters: fakeAdapters().adapters });
    const res = await app.inject({ method: "POST", url: "/v1/chat/completions" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { type: "invalid_request" } });
  });
});

describe("model resolution and GET /v1/models", () => {
  it("returns 400 with param model for an unknown model", async () => {
    const res = await post({ ...ok, model: "gpt-4o" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: { type: "invalid_request", param: "model" },
    });
    expect(res.json<{ error: { message: string } }>().error.message).toContain(
      'unknown model "gpt-4o"',
    );
  });

  it("accepts an exact model id as well as an alias", async () => {
    expect((await post({ ...ok, model: "groq/openai/gpt-oss-20b" })).statusCode).toBe(200);
  });

  it("lists aliases and model ids in OpenAI's format", async () => {
    app = buildServer({ config: realConfig, adapters: fakeAdapters().adapters });
    const res = await app.inject({ method: "GET", url: "/v1/models" });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ object: string; data: Record<string, unknown>[] }>();
    expect(body.object).toBe("list");
    expect(body.data.map((m) => m.id)).toEqual([
      "fast",
      "smart",
      "local",
      "groq/openai/gpt-oss-20b",
      "gemini/gemini-3.1-flash-lite",
      "ollama/qwen2.5-coder:7b",
    ]);
    expect(body.data[0]).toEqual({ id: "fast", object: "model", created: 0, owned_by: "groq" });
  });
});

describe("server error handling", () => {
  it("returns an OpenAI-style 404 for an unknown route", async () => {
    app = buildServer({ config: realConfig, adapters: fakeAdapters().adapters });
    const res = await app.inject({ method: "GET", url: "/v1/nope" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      error: {
        message: "unknown route: GET /v1/nope",
        type: "invalid_request",
        code: "invalid_request",
        param: null,
      },
    });
  });

  it("turns an unexpected crash into a generic 500 without leaking its detail", async () => {
    app = buildServer({ config: realConfig, adapters: fakeAdapters().adapters });
    app.get("/boom", () => {
      throw new Error("secret detail: /home/x/.env");
    });
    const res = await app.inject({ method: "GET", url: "/boom" });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: {
        message: "internal server error",
        type: "internal_error",
        code: "internal_error",
        param: null,
      },
    });
    expect(res.body).not.toContain("secret");
  });
});
