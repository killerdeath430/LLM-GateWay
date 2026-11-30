/**
 * Provider keys and client keys never appear in logged output (brief, Unit 1.5).
 *
 * Runs the real server with the REAL Groq and Gemini adapters (fetch mocked, no network) and
 * logging captured in memory, then forces the situations where a key is most likely to leak:
 *   - a provider error message that contains our provider key,
 *   - an unexpected crash whose message contains the provider key (logged with its stack),
 *   - requests carrying valid and invalid client keys.
 * The provider keys deliberately have no recognizable prefix (like the real Gemini key), so
 * only exact-value scrubbing can catch them.
 */
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scrubSecrets } from "../src/logging/redact.js";
import { GeminiAdapter } from "../src/providers/gemini.js";
import { GroqAdapter } from "../src/providers/groq.js";
import { OllamaAdapter } from "../src/providers/ollama.js";
import { buildServer } from "../src/server.js";
import { realConfig } from "./helpers/config.js";
import { jsonResponse } from "./helpers/fetch-mock.js";
import { testAuth } from "./helpers/key-store.js";

const GROQ_KEY = "groq-live-key-1111111111111111";
const GEMINI_KEY = "gemini-live-key-2222222222222222";

let app: FastifyInstance | undefined;
afterEach(async () => {
  vi.unstubAllGlobals();
  await app?.close();
  app = undefined;
});

describe("logged output never contains a key", () => {
  it("scrubs provider and client keys from every log line", async () => {
    const lines: string[] = [];
    const auth = testAuth();
    app = buildServer({
      config: realConfig,
      adapters: {
        groq: new GroqAdapter({ apiKey: GROQ_KEY }),
        gemini: new GeminiAdapter({ apiKey: GEMINI_KEY }),
        ollama: new OllamaAdapter(),
      },
      keyStore: auth.keyStore,
      logging: {
        destination: { write: (l: string) => lines.push(l) },
        secrets: [GROQ_KEY, GEMINI_KEY],
        level: "debug",
      },
    });

    // groq: provider error that quotes our key; gemini: a crash whose message contains our key
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        url.includes("groq")
          ? Promise.resolve(jsonResponse(401, { error: { message: `bad key ${GROQ_KEY}` } }))
          : Promise.reject(new Error(`proxy failure for key=${GEMINI_KEY}`)),
      ),
    );

    const chat = (model: string, authorization: string) =>
      (app as FastifyInstance).inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { "content-type": "application/json", authorization },
        payload: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
      });

    expect((await chat("fast", `Bearer ${auth.key}`)).statusCode).toBe(502);
    expect((await chat("smart", `Bearer ${auth.key}`)).statusCode).toBe(500);
    const forged = `gw_${"A".repeat(43)}`;
    expect((await chat("fast", `Bearer ${forged}`)).statusCode).toBe(401);
    app.log.info({ headers: { authorization: `Bearer ${auth.key}` } }, "explicit header log");

    const all = lines.join("");
    expect(lines.length).toBeGreaterThan(4); // logging really happened
    expect(all).toContain("unhandled error"); // the crash (with its stack) was logged
    for (const secret of [GROQ_KEY, GEMINI_KEY, auth.key, forged]) {
      expect(all).not.toContain(secret);
    }
    expect(all).toContain("***");
  });
});

describe("scrubSecrets", () => {
  it("masks exact values, client keys and provider-key shapes, but not short secrets", () => {
    const client = `gw_${"b".repeat(43)}`;
    const text = `a=EXACTVALUE123 b=${client} c=gsk_${"x".repeat(24)} d=AIza${"y".repeat(24)} e=short`;
    expect(scrubSecrets(text, ["EXACTVALUE123", "short", undefined])).toBe(
      "a=*** b=gw_*** c=*** d=*** e=short",
    );
  });
});
