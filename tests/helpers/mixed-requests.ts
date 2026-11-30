/**
 * The brief's Unit 1.7 scenario: 10 mixed requests (stream / non-stream, success / error) through
 * a real server with fake providers. Returns each request's x-request-id and the row fields it
 * must produce. Used by tests/request-logging.test.ts (in-memory sink) and
 * tests/db/request-logs.db.test.ts (real Postgres), so both check exactly the same thing.
 *
 * Expected costs are hand calculations from config/prices.yaml (USD per 1M tokens):
 *   groq $0.075 in / $0.30 out, gemini $0.25 / $1.50, ollama 0.
 */
import type { FastifyInstance } from "fastify";
import { expect } from "vitest";
import { GatewayError } from "../../src/core/errors.js";
import type { StreamChunk } from "../../src/core/types.js";
import type { RequestLogRow } from "../../src/logging/request-log.js";
import { answer, type fakeAdapters } from "./fake-adapters.js";

export const PROMPT = "Reply with exactly: pong"; // 24 characters

export interface Expected {
  name: string;
  requestId: string;
  status: number;
  row: Partial<RequestLogRow>;
}

async function* chunks(...cs: (StreamChunk | Error)[]): AsyncGenerator<StreamChunk> {
  for (const c of cs) {
    await Promise.resolve();
    if (c instanceof Error) throw c;
    yield c;
  }
}

export async function runMixedRequests(
  app: FastifyInstance,
  fakes: ReturnType<typeof fakeAdapters>,
  authHeader: string,
  apiKeyId: string,
): Promise<Expected[]> {
  const messages = [{ role: "user", content: PROMPT }];
  const results: Expected[] = [];

  async function send(
    name: string,
    body: object,
    status: number,
    row: Partial<RequestLogRow>,
    withKey = true,
  ) {
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: {
        "content-type": "application/json",
        ...(withKey ? { authorization: authHeader } : {}),
      },
      payload: JSON.stringify(body),
    });
    expect(res.statusCode, name).toBe(status);
    const requestId = res.headers["x-request-id"];
    expect(typeof requestId, `${name}: x-request-id header`).toBe("string");
    results.push({ name, requestId: requestId as string, status, row });
  }

  // 1. non-stream success, provider usage: 80 x 0.075 + 30 x 0.30 = 6 + 9 = 15 micro-USD
  fakes.groq.behaviour = answer({
    usage: { inputTokens: 80, outputTokens: 30, reasoningTokens: 20 },
  });
  await send("fast ok", { model: "fast", messages }, 200, {
    api_key_id: apiKeyId,
    requested_model: "fast",
    provider: "groq",
    provider_model: "openai/gpt-oss-20b",
    stream: false,
    error_type: null,
    input_tokens: 80,
    output_tokens: 30,
    token_source: "provider",
    cost_usd: "0.00001500",
  });

  // 2. stream success on Gemini: 17 x 0.25 + 14 x 1.50 = 4.25 + 21 = 25.25 micro-USD
  fakes.gemini.streamer = () =>
    chunks(
      { type: "delta", text: "pong" },
      {
        type: "done",
        model: "gemini-3.1-flash-lite",
        finishReason: "stop",
        usage: { inputTokens: 17, outputTokens: 14, reasoningTokens: 6 },
      },
    );
  await send("smart stream ok", { model: "smart", messages, stream: true }, 200, {
    requested_model: "smart",
    provider: "gemini",
    stream: true,
    error_type: null,
    input_tokens: 17,
    output_tokens: 14,
    token_source: "provider",
    cost_usd: "0.00002525",
  });

  // 3. local model: free
  fakes.ollama.behaviour = answer({
    usage: { inputTokens: 45, outputTokens: 37, reasoningTokens: null },
  });
  await send("local ok", { model: "local", messages }, 200, {
    provider: "ollama",
    input_tokens: 45,
    output_tokens: 37,
    token_source: "provider",
    cost_usd: "0.00000000",
  });

  // 4. no usage reported: estimated. Prompt 24 chars -> 6 tokens; answer "pong!" 5 chars -> 2.
  //    6 x 0.075 + 2 x 0.30 = 0.45 + 0.60 = 1.05 micro-USD
  fakes.groq.behaviour = answer({ content: "pong!", usage: null });
  await send("fast estimated", { model: "fast", messages }, 200, {
    input_tokens: 6,
    output_tokens: 2,
    token_source: "estimated",
    cost_usd: "0.00000105",
  });

  // 5. stream fails mid-way: the client already got 200; tokens unknown
  fakes.groq.streamer = () =>
    chunks(
      { type: "delta", text: "po" },
      new GatewayError("provider_unavailable", "groq failed mid-stream: x", { provider: "groq" }),
    );
  await send("fast stream mid-error", { model: "fast", messages, stream: true }, 200, {
    stream: true,
    error_type: "provider_unavailable",
    input_tokens: null,
    token_source: null,
    cost_usd: null,
  });

  // 6. provider rate limit (non-stream)
  fakes.groq.behaviour = () =>
    Promise.reject(
      new GatewayError("provider_rate_limited", "groq returned HTTP 429", { provider: "groq" }),
    );
  await send("fast 429", { model: "fast", messages }, 429, {
    provider: "groq",
    error_type: "provider_rate_limited",
    cost_usd: null,
  });

  // 7. stream fails before the first chunk: a normal JSON 503
  fakes.gemini.streamer = () =>
    chunks(
      new GatewayError("provider_unavailable", "gemini returned HTTP 503", { provider: "gemini" }),
    );
  await send("smart stream 503", { model: "smart", messages, stream: true }, 503, {
    provider: "gemini",
    stream: true,
    error_type: "provider_unavailable",
  });

  // 8. unknown model: no provider chosen
  await send("unknown model", { model: "gpt-4o", messages }, 400, {
    requested_model: "gpt-4o",
    provider: null,
    provider_model: null,
    error_type: "invalid_request",
  });

  // 9. unsupported field: the model is recorded (read before validation), the prompt is not
  await send("tools rejected", { model: "fast", messages, tools: [] }, 400, {
    requested_model: "fast",
    provider: null,
    error_type: "invalid_request",
    prompt_hash: null,
  });

  // 10. no API key: auth runs before the body is read, so neither key nor model is known
  await send(
    "no key",
    { model: "fast", messages },
    401,
    { api_key_id: null, requested_model: "", error_type: "auth_error", provider: null },
    false,
  );

  return results;
}

/** Checks a row against what its request should have produced. */
export function expectRow(row: RequestLogRow | undefined, e: Expected): void {
  expect(row, `${e.name}: row exists`).toBeDefined();
  expect(row?.status, `${e.name}: status`).toBe(e.status);
  for (const [k, v] of Object.entries(e.row)) {
    expect(row?.[k as keyof RequestLogRow], `${e.name}: ${k}`).toEqual(v);
  }
}
