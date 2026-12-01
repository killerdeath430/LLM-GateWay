/**
 * Unit 1.9: the official OpenAI SDK (openai@7.66.0), unmodified, against the real gateway server
 * listening on a random local port, with fake providers (no network, no cost).
 *
 * Proves the brief's claim: an OpenAI client works by changing only baseURL and the API key,
 * for non-streaming and streaming, and gateway errors surface as the SDK's own error classes.
 */
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import OpenAI from "openai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GatewayError } from "../src/core/errors.js";
import type { StreamChunk } from "../src/core/types.js";
import { buildServer } from "../src/server.js";
import { realConfig } from "./helpers/config.js";
import { answer, fakeAdapters, okStream } from "./helpers/fake-adapters.js";
import { testAuth } from "./helpers/key-store.js";

const fakes = fakeAdapters();
const auth = testAuth();
let app: FastifyInstance;
let client: OpenAI;
let baseURL: string;

beforeAll(async () => {
  app = buildServer({ config: realConfig, adapters: fakes.adapters, keyStore: auth.keyStore });
  await app.listen({ port: 0, host: "127.0.0.1" });
  baseURL = `http://127.0.0.1:${String((app.server.address() as AddressInfo).port)}/v1`;
  // The only two gateway-specific settings:
  client = new OpenAI({ baseURL, apiKey: auth.key, maxRetries: 0 });
});

afterAll(async () => {
  await app.close();
});

const messages = [{ role: "user" as const, content: "Reply with exactly: pong" }];

async function* chunks(...cs: (StreamChunk | Error)[]): AsyncGenerator<StreamChunk> {
  for (const c of cs) {
    await Promise.resolve();
    if (c instanceof Error) throw c;
    yield c;
  }
}

describe("official OpenAI SDK against the gateway", () => {
  it("lists models", async () => {
    const ids: string[] = [];
    for await (const m of client.models.list()) ids.push(m.id);
    expect(ids).toEqual([
      "fast",
      "smart",
      "local",
      "groq/openai/gpt-oss-20b",
      "gemini/gemini-3.1-flash-lite",
      "ollama/qwen2.5-coder:7b",
    ]);
  });

  it("non-streaming: parses the completion, usage and the x-request-id header", async () => {
    fakes.groq.behaviour = answer({
      content: "pong",
      usage: { inputTokens: 80, outputTokens: 30, reasoningTokens: 20 },
    });
    const { data, response } = await client.chat.completions
      // max_tokens is in the gateway's supported subset (the brief); the SDK now prefers
      // max_completion_tokens, which the gateway rejects with a 400 naming the field.
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      .create({ model: "fast", messages, max_tokens: 64 })
      .withResponse();
    expect(data.object).toBe("chat.completion");
    expect(data.model).toBe("groq/openai/gpt-oss-20b");
    expect(data.choices[0]?.message).toMatchObject({ role: "assistant", content: "pong" });
    expect(data.choices[0]?.finish_reason).toBe("stop");
    expect(data.usage).toMatchObject({
      prompt_tokens: 80,
      completion_tokens: 30,
      total_tokens: 110,
      completion_tokens_details: { reasoning_tokens: 20 },
    });
    expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("streaming: iterates OpenAI chunks to the end ([DONE])", async () => {
    fakes.gemini.streamer = okStream;
    const stream = await client.chat.completions.create({
      model: "smart",
      messages,
      stream: true,
    });
    let text = "";
    const finishes: (string | null)[] = [];
    for await (const chunk of stream) {
      expect(chunk.object).toBe("chat.completion.chunk");
      text += chunk.choices[0]?.delta.content ?? "";
      finishes.push(chunk.choices[0]?.finish_reason ?? null);
    }
    expect(text).toBe("ok from gemini");
    expect(finishes.at(-1)).toBe("stop");
  });

  it("raises the SDK's own error classes for gateway errors", async () => {
    const bad = new OpenAI({ baseURL, apiKey: "gw_wrong", maxRetries: 0 });
    await expect(bad.chat.completions.create({ model: "fast", messages })).rejects.toBeInstanceOf(
      OpenAI.AuthenticationError,
    );

    const tools = client.chat.completions.create({
      model: "fast",
      messages,
      tools: [{ type: "function", function: { name: "f", parameters: {} } }],
    });
    await expect(tools).rejects.toBeInstanceOf(OpenAI.BadRequestError);
    await expect(tools).rejects.toMatchObject({
      status: 400,
      param: "tools",
      type: "invalid_request",
    });

    fakes.groq.behaviour = () =>
      Promise.reject(
        new GatewayError("provider_rate_limited", "groq returned HTTP 429", { provider: "groq" }),
      );
    await expect(
      client.chat.completions.create({ model: "fast", messages }),
    ).rejects.toBeInstanceOf(OpenAI.RateLimitError);
  });

  it("a mid-stream provider failure makes the SDK throw (no silent truncation)", async () => {
    fakes.groq.streamer = () =>
      chunks(
        { type: "delta", text: "par" },
        new GatewayError("provider_unavailable", "groq failed mid-stream: overloaded", {
          provider: "groq",
        }),
      );
    const stream = await client.chat.completions.create({ model: "fast", messages, stream: true });
    let text = "";
    const consume = async () => {
      for await (const chunk of stream) text += chunk.choices[0]?.delta.content ?? "";
    };
    await expect(consume()).rejects.toThrow(/overloaded/);
    expect(text).toBe("par"); // what arrived before the failure
  });
});

describe("known limitation", () => {
  it("rejects max_completion_tokens (not in the brief's field list) with a 400 naming it", async () => {
    const req = client.chat.completions.create({
      model: "fast",
      messages,
      max_completion_tokens: 64,
    });
    await expect(req).rejects.toBeInstanceOf(OpenAI.BadRequestError);
    await expect(req).rejects.toMatchObject({ param: "max_completion_tokens" });
  });
});
