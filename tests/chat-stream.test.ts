/**
 * POST /v1/chat/completions with stream: true (Unit 1.6b), using fake adapters (no network):
 * the exact SSE sequence ending with [DONE], errors before and after the first chunk, TTFB
 * capture, and a real client disconnect cancelling the upstream request.
 */
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { GatewayError } from "../src/core/errors.js";
import type { StreamChunk } from "../src/core/types.js";
import { buildServer } from "../src/server.js";
import { realConfig } from "./helpers/config.js";
import { fakeAdapters } from "./helpers/fake-adapters.js";
import { testAuth } from "./helpers/key-store.js";

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const user = [{ role: "user", content: "hi" }];

function setup() {
  const fakes = fakeAdapters();
  const auth = testAuth();
  const logs: string[] = [];
  app = buildServer({
    config: realConfig,
    adapters: fakes.adapters,
    keyStore: auth.keyStore,
    logging: { destination: { write: (l: string) => logs.push(l) }, secrets: [] },
  });
  const post = (body: object) =>
    (app as FastifyInstance).inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { "content-type": "application/json", ...auth.headers },
      payload: JSON.stringify(body),
    });
  return { ...fakes, auth, logs, post };
}

/** The `data:` payloads of an SSE body, in order. */
function events(body: string): string[] {
  return body
    .split("\n\n")
    .filter((e) => e.trim() !== "")
    .map((e) => {
      expect(e.startsWith("data: ")).toBe(true);
      return e.slice("data: ".length);
    });
}

type Chunk = {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: { index: number; delta: Record<string, unknown>; finish_reason: string | null }[];
};

async function* chunks(...cs: (StreamChunk | Error)[]): AsyncGenerator<StreamChunk> {
  for (const c of cs) {
    await Promise.resolve();
    if (c instanceof Error) throw c;
    yield c;
  }
}
const done = (finishReason: "stop" | "length" = "stop"): StreamChunk => ({
  type: "done",
  model: "openai/gpt-oss-20b",
  finishReason,
  usage: null,
});

describe("SSE stream", () => {
  it("sends OpenAI chunks (role first, text pieces, finish) and ends with [DONE]", async () => {
    const s = setup();
    s.groq.streamer = () =>
      chunks({ type: "delta", text: "Hel" }, { type: "delta", text: "lo" }, done());
    const res = await s.post({ model: "fast", messages: user, stream: true });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/event-stream; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("no-cache");
    const ev = events(res.body);
    expect(ev.at(-1)).toBe("[DONE]");
    const parsed = ev.slice(0, -1).map((e) => JSON.parse(e) as Chunk);
    expect(parsed.map((c) => c.choices[0])).toEqual([
      { index: 0, delta: { role: "assistant", content: "Hel" }, finish_reason: null },
      { index: 0, delta: { content: "lo" }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: "stop" },
    ]);
    const first = parsed[0];
    expect(first?.id).toMatch(/^chatcmpl-[0-9a-f-]{36}$/);
    for (const c of parsed) {
      expect([c.id, c.object, c.created, c.model]).toEqual([
        first?.id,
        "chat.completion.chunk",
        first?.created,
        "groq/openai/gpt-oss-20b",
      ]);
    }
    expect(s.groq.calls[0]).toMatchObject({
      requestedModel: "fast",
      providerModel: "openai/gpt-oss-20b",
    });
  });

  it("handles an empty answer (only done): role chunk with empty content, then length", async () => {
    const s = setup();
    s.groq.streamer = () => chunks(done("length"));
    const ev = events((await s.post({ model: "fast", messages: user, stream: true })).body);
    expect(ev.map((e) => (e === "[DONE]" ? e : (JSON.parse(e) as Chunk).choices[0]))).toEqual([
      { index: 0, delta: { role: "assistant", content: "" }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: "length" },
      "[DONE]",
    ]);
  });

  it("answers an error before the first chunk as normal JSON with the right status", async () => {
    const s = setup();
    s.groq.streamer = () =>
      chunks(
        new GatewayError("provider_rate_limited", "groq returned HTTP 429: slow down", {
          provider: "groq",
        }),
      );
    const res = await s.post({ model: "fast", messages: user, stream: true });
    expect(res.statusCode).toBe(429);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.json()).toEqual({
      error: {
        message: "groq returned HTTP 429: slow down",
        type: "provider_rate_limited",
        code: "provider_rate_limited",
        param: null,
      },
    });
  });

  it("sends a mid-stream provider error as an error event and no [DONE]", async () => {
    const s = setup();
    s.groq.streamer = () =>
      chunks(
        { type: "delta", text: "partial" },
        new GatewayError("provider_unavailable", "groq failed mid-stream: overloaded", {
          provider: "groq",
        }),
      );
    const res = await s.post({ model: "fast", messages: user, stream: true });
    expect(res.statusCode).toBe(200); // headers were already sent
    const ev = events(res.body);
    expect(ev).not.toContain("[DONE]");
    expect(JSON.parse(ev.at(-1) ?? "")).toEqual({
      error: {
        message: "groq failed mid-stream: overloaded",
        type: "provider_unavailable",
        code: "provider_unavailable",
        param: null,
      },
    });
  });

  it("sends an unexpected mid-stream crash as a generic internal_error, without detail", async () => {
    const s = setup();
    s.groq.streamer = () => chunks({ type: "delta", text: "a" }, new Error("secret internals"));
    const res = await s.post({ model: "fast", messages: user, stream: true });
    expect(res.body).not.toContain("secret");
    expect(JSON.parse(events(res.body).at(-1) ?? "")).toMatchObject({
      error: { type: "internal_error", message: "internal server error" },
    });
  });

  it("still validates, resolves and authenticates before streaming", async () => {
    const s = setup();
    expect((await s.post({ model: "nope", messages: user, stream: true })).statusCode).toBe(400);
    expect((await s.post({ model: "fast", messages: user, stream: "yes" })).statusCode).toBe(400);
    const noKey = await (app as FastifyInstance).inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ model: "fast", messages: user, stream: true }),
    });
    expect(noKey.statusCode).toBe(401);
    expect(s.groq.calls).toHaveLength(0);
  });

  it("captures TTFB and total time and logs them when the stream finishes", async () => {
    const s = setup();
    s.groq.streamer = async function* () {
      await new Promise((r) => setTimeout(r, 30)); // provider thinks before the first token
      yield { type: "delta", text: "a" };
      await new Promise((r) => setTimeout(r, 30));
      yield done();
    };
    await s.post({ model: "fast", messages: user, stream: true });
    const line = s.logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((l) => l.msg === "stream finished");
    expect(line).toMatchObject({
      provider: "groq",
      model: "groq/openai/gpt-oss-20b",
      finishReason: "stop",
    });
    const ttfb = line?.ttfbMs as number;
    const total = line?.totalMs as number;
    expect(ttfb).toBeGreaterThanOrEqual(25);
    expect(total).toBeGreaterThanOrEqual(ttfb + 25);
  });
});

describe("client disconnect", () => {
  it("aborts the upstream request when the client hangs up mid-stream", async () => {
    const s = setup();
    let produced = 0;
    let upstreamReason: unknown = null;
    s.groq.streamer = async function* (_req, signal) {
      yield { type: "delta", text: "first" };
      produced++;
      // Keep producing slowly until the gateway aborts us, like a long provider answer.
      for (;;) {
        await new Promise((r) => setTimeout(r, 20));
        if (signal.aborted) break;
        yield { type: "delta", text: "." };
        produced++;
      }
      upstreamReason = signal.reason;
      throw signal.reason;
    };
    await (app as FastifyInstance).listen({ port: 0, host: "127.0.0.1" });
    const { port } = (app as FastifyInstance).server.address() as AddressInfo;

    await new Promise<void>((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          path: "/v1/chat/completions",
          method: "POST",
          headers: { "content-type": "application/json", ...s.auth.headers },
        },
        (res) => {
          res.once("data", () => {
            req.destroy(); // hang up after the first chunk arrives
            resolve();
          });
        },
      );
      req.on("error", (e: NodeJS.ErrnoException) => {
        if (e.code !== "ECONNRESET") reject(e);
      });
      req.end(JSON.stringify({ model: "fast", messages: user, stream: true }));
    });

    // Wait (bounded) for the gateway to notice and abort the provider side.
    for (let i = 0; i < 50 && upstreamReason === null; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((upstreamReason as DOMException | null)?.name).toBe("AbortError");
    const producedAtAbort = produced;
    await new Promise((r) => setTimeout(r, 100));
    expect(produced).toBe(producedAtAbort); // the fake provider really stopped
  });
});
