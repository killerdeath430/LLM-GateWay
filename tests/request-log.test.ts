/** buildLogRow: token source, estimation, cost, overhead and privacy rules (pure, no DB). */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parsePrices } from "../src/config/prices.js";
import {
  buildLogRow,
  estimateTokens,
  promptHash,
  type RequestRecord,
} from "../src/logging/request-log.js";
import { realConfig } from "./helpers/config.js";

const prices = parsePrices(
  readFileSync(join(import.meta.dirname, "..", "config", "prices.yaml"), "utf8"),
  realConfig.models,
);

const messages = [
  { role: "system" as const, content: "be brief" }, // 8 chars
  { role: "user" as const, content: "Reply with exactly: pong" }, // 24 chars
];

const base: RequestRecord = {
  requestId: "11111111-1111-4111-8111-111111111111",
  apiKeyId: "key-1",
  requestedModel: "fast",
  stream: false,
  status: 200,
  errorType: null,
  target: { id: "groq/openai/gpt-oss-20b", provider: "groq", providerModel: "openai/gpt-oss-20b" },
  answeringModel: "openai/gpt-oss-20b",
  usage: { inputTokens: 80, outputTokens: 30, reasoningTokens: 20 },
  completed: true,
  answerChars: 4,
  messages,
  ttfbMs: 600,
  totalMs: 650,
  upstreamMs: 640,
};

describe("buildLogRow", () => {
  it("uses provider-reported usage and prices it exactly", () => {
    expect(buildLogRow(base, prices)).toEqual({
      request_id: base.requestId,
      api_key_id: "key-1",
      requested_model: "fast",
      provider: "groq",
      provider_model: "openai/gpt-oss-20b",
      stream: false,
      status: 200,
      error_type: null,
      input_tokens: 80,
      output_tokens: 30,
      token_source: "provider",
      ttfb_ms: 600,
      latency_total_ms: 650,
      gateway_overhead_ms: 10,
      cost_usd: "0.00001500",
      prompt_hash: promptHash(messages),
    });
  });

  it("estimates (and labels) tokens when the provider reported none but the answer completed", () => {
    const row = buildLogRow({ ...base, usage: null, answerChars: 10 }, prices);
    // prompt 8 + 24 = 32 chars -> 8 tokens; answer 10 chars -> 3 tokens
    expect([row.input_tokens, row.output_tokens, row.token_source]).toEqual([8, 3, "estimated"]);
    // 8 x $0.075/M + 3 x $0.30/M = 0.0000006 + 0.0000009 = 0.0000015
    expect(row.cost_usd).toBe("0.00000150");
  });

  it("leaves tokens and cost NULL (unknown, not 0) when no complete answer exists", () => {
    const row = buildLogRow(
      { ...base, usage: null, completed: false, status: 429, errorType: "provider_rate_limited" },
      prices,
    );
    expect([row.input_tokens, row.output_tokens, row.token_source, row.cost_usd]).toEqual([
      null,
      null,
      null,
      null,
    ]);
    expect([row.status, row.error_type, row.provider]).toEqual([
      429,
      "provider_rate_limited",
      "groq",
    ]);
  });

  it("logs a request rejected before routing (401, bad body) with what is known", () => {
    const row = buildLogRow(
      {
        ...base,
        apiKeyId: null,
        requestedModel: null,
        status: 401,
        errorType: "auth_error",
        target: null,
        answeringModel: null,
        usage: null,
        completed: false,
        messages: null,
        ttfbMs: null,
        upstreamMs: null,
      },
      prices,
    );
    expect(row).toMatchObject({
      api_key_id: null,
      requested_model: "",
      provider: null,
      provider_model: null,
      status: 401,
      error_type: "auth_error",
      cost_usd: null,
      prompt_hash: null,
      gateway_overhead_ms: null,
    });
  });

  it("records the model that answered, falling back to the configured one", () => {
    expect(
      buildLogRow({ ...base, answeringModel: "redirected-model" }, prices).provider_model,
    ).toBe("redirected-model");
    expect(buildLogRow({ ...base, answeringModel: null }, prices).provider_model).toBe(
      "openai/gpt-oss-20b",
    );
  });

  it("prices Ollama at 0 and never stores prompt or answer text", () => {
    const row = buildLogRow(
      {
        ...base,
        target: {
          id: "ollama/qwen2.5-coder:7b",
          provider: "ollama",
          providerModel: "qwen2.5-coder:7b",
        },
        usage: { inputTokens: 45, outputTokens: 37, reasoningTokens: null },
      },
      prices,
    );
    expect(row.cost_usd).toBe("0.00000000");
    expect(JSON.stringify(row)).not.toContain("pong");
    expect(JSON.stringify(row)).not.toContain("be brief");
  });
});

describe("helpers", () => {
  it("estimates ~4 characters per token, rounding up", () => {
    expect([estimateTokens(0), estimateTokens(1), estimateTokens(4), estimateTokens(5)]).toEqual([
      0, 1, 1, 2,
    ]);
  });

  it("hashes roles and contents deterministically, and roles matter", () => {
    const expected = createHash("sha256")
      .update(
        JSON.stringify([
          ["system", "be brief"],
          ["user", "Reply with exactly: pong"],
        ]),
      )
      .digest("hex");
    expect(promptHash(messages)).toBe(expected);
    expect(promptHash([{ role: "assistant", content: "be brief" }])).not.toBe(
      promptHash([{ role: "user", content: "be brief" }]),
    );
  });
});
