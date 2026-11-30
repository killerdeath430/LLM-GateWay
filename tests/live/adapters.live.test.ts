/**
 * Live smoke test: one tiny real call per adapter. Run with `npm run test:live` only.
 * Each call costs one free-tier request (Ollama is local). Keys come from .env; a provider
 * without a key is skipped, not failed. Ollama is skipped when
 * SKIP_OLLAMA=1 (e.g. when the local server isn't running).
 *
 * Checks the adapter against the real API, not the mocks: right shape back, non-empty answer,
 * usage reported. Prints nothing that could contain a key.
 */
import { describe, expect, it } from "vitest";
import type { ChatRequest } from "../../src/core/types.js";
import { GeminiAdapter } from "../../src/providers/gemini.js";
import { GroqAdapter } from "../../src/providers/groq.js";
import { OllamaAdapter } from "../../src/providers/ollama.js";
import { collectChecked } from "../helpers/adapter-contract.js";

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

describe.skipIf(process.env.SKIP_OLLAMA === "1")("ollama (live, local)", () => {
  it("answers a tiny prompt", async () => {
    const adapter = new OllamaAdapter(
      process.env.OLLAMA_BASE_URL ? { baseUrl: process.env.OLLAMA_BASE_URL } : {},
    );
    const req: ChatRequest = { ...base, provider: "ollama", providerModel: "qwen2.5-coder:7b" };
    // Generous: the first call may include loading the model into memory.
    const res = await adapter.complete(req, AbortSignal.timeout(110_000));
    expect(res.content.toLowerCase()).toContain("pong");
    expect(res.finishReason).toBe("stop");
    expect(res.usage?.outputTokens).toBeGreaterThan(0);
  });
});

/**
 * Streaming (Unit 1.6a): the same tiny prompt through each adapter's stream(), checked with the
 * adapter contract (deltas, then exactly one done). Run alone with: -t "streams"
 */
describe("live streams", () => {
  const ollamaCfg = process.env.OLLAMA_BASE_URL ? { baseUrl: process.env.OLLAMA_BASE_URL } : {};
  const cases = [
    {
      name: "groq",
      skip: !process.env.GROQ_API_KEY,
      adapter: new GroqAdapter({ apiKey: process.env.GROQ_API_KEY }),
      model: "openai/gpt-oss-20b",
    },
    {
      name: "gemini",
      skip: !process.env.GEMINI_API_KEY,
      adapter: new GeminiAdapter({ apiKey: process.env.GEMINI_API_KEY }),
      model: "gemini-3.1-flash-lite",
    },
    {
      name: "ollama",
      skip: process.env.SKIP_OLLAMA === "1",
      adapter: new OllamaAdapter(ollamaCfg),
      model: "qwen2.5-coder:7b",
    },
  ] as const;

  for (const c of cases) {
    it.skipIf(c.skip)(`${c.name} streams a tiny prompt`, async () => {
      const req: ChatRequest = { ...base, provider: c.name, providerModel: c.model };
      const { text, done } = await collectChecked(
        c.adapter.stream(req, AbortSignal.timeout(110_000)),
      );
      expect(text.toLowerCase()).toContain("pong");
      expect(done.finishReason).toBe("stop");
      expect(done.usage?.outputTokens).toBeGreaterThan(0);
    });
  }
});
