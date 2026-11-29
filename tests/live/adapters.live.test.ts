/**
 * Live smoke test: one tiny real call per adapter. Run with `npm run test:live` only.
 * Each call costs one free-tier request (Ollama is local). Keys come from .env; a provider
 * without a key is skipped, not failed. Ollama is added in Unit 1.3c.
 *
 * Checks the adapter against the real API, not the mocks: right shape back, non-empty answer,
 * usage reported. Prints nothing that could contain a key.
 */
import { describe, expect, it } from "vitest";
import type { ChatRequest } from "../../src/core/types.js";
import { GeminiAdapter } from "../../src/providers/gemini.js";
import { GroqAdapter } from "../../src/providers/groq.js";

const base = {
  requestedModel: "live-test",
  messages: [{ role: "user" as const, content: "Reply with exactly: pong" }],
  temperature: 0,
  // Generous: gpt-oss spends part of the budget on hidden reasoning before answering.
  maxTokens: 256,
};

describe.skipIf(!process.env.GROQ_API_KEY)("groq (live)", () => {
  it("answers a tiny prompt", async () => {
    const adapter = new GroqAdapter({ apiKey: process.env.GROQ_API_KEY });
    const req: ChatRequest = { ...base, provider: "groq", providerModel: "openai/gpt-oss-20b" };
    const res = await adapter.complete(req, AbortSignal.timeout(60_000));
    expect(res.content.toLowerCase()).toContain("pong");
    expect(res.finishReason).toBe("stop");
    expect(res.usage?.inputTokens).toBeGreaterThan(0);
    expect(res.usage?.outputTokens).toBeGreaterThan(0);
  });
});

describe.skipIf(!process.env.GEMINI_API_KEY)("gemini (live)", () => {
  it("answers a tiny prompt", async () => {
    const adapter = new GeminiAdapter({ apiKey: process.env.GEMINI_API_KEY });
    const req: ChatRequest = {
      ...base,
      provider: "gemini",
      providerModel: "gemini-3.1-flash-lite",
    };
    const res = await adapter.complete(req, AbortSignal.timeout(60_000));
    expect(res.content.toLowerCase()).toContain("pong");
    expect(res.finishReason).toBe("stop");
    expect(res.usage?.inputTokens).toBeGreaterThan(0);
  });
});
