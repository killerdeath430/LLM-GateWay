/** Unit 1.8 offline tests: pair schedule, gateway client (mocked), overhead summary maths. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPairSchedule } from "../scripts/lib/baseline-plan.js";
import { PROVIDERS } from "../scripts/lib/direct-stream.js";
import { streamGateway } from "../scripts/lib/gateway-stream.js";
import { type OverheadRow, summarizeOverhead } from "../scripts/lib/overhead-summary.js";
import { mockFetch, streamingResponse } from "./helpers/fetch-mock.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const ids20 = Array.from({ length: 20 }, (_, i) => `p${String(i + 1)}`);

describe("buildPairSchedule", () => {
  const s = buildPairSchedule(ids20, 5, PROVIDERS);

  it("has 6 warm-ups + 600 measured calls (300 pairs), seq in order", () => {
    expect(s).toHaveLength(606);
    expect(s.map((e) => e.seq)).toEqual(s.map((_, i) => i));
    expect(s.filter((e) => e.warmup)).toHaveLength(6);
    expect(new Set(s.filter((e) => !e.warmup).map((e) => e.pair)).size).toBe(300);
  });

  it("puts both sides of a pair back to back, same prompt and provider", () => {
    const measured = s.filter((e) => !e.warmup);
    for (let i = 0; i < measured.length; i += 2) {
      const [a, b] = [measured[i], measured[i + 1]];
      expect(a?.pair).toBe(b?.pair);
      expect([a?.promptId, a?.provider, a?.rep]).toEqual([b?.promptId, b?.provider, b?.rep]);
      expect(new Set([a?.side, b?.side])).toEqual(new Set(["direct", "gateway"]));
    }
  });

  it("alternates which side goes first, balanced per provider", () => {
    const measured = s.filter((e) => !e.warmup);
    for (const p of PROVIDERS) {
      const firsts = measured.filter((e, i) => i % 2 === 0 && e.provider === p);
      const directFirst = firsts.filter((e) => e.side === "direct").length;
      expect(firsts).toHaveLength(100);
      expect(Math.abs(directFirst - 50)).toBeLessThanOrEqual(2);
    }
  });
});

describe("streamGateway", () => {
  const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
  const chunk = (delta: object, finish: string | null = null) =>
    sse({
      id: "c1",
      object: "chat.completion.chunk",
      model: "groq/m",
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
  const prompt = {
    messages: [{ role: "user" as const, content: "hi" }],
    maxTokens: 64,
    temperature: 0,
  };
  const cfg = { baseUrl: "http://gw.test", apiKey: "gw_SECRETKEYVALUE", timeoutMs: 2000 };

  it("measures TTFB, TTFT and total, captures x-request-id, sends the right request", async () => {
    const calls = mockFetch((_c, signal) => {
      const r = streamingResponse(
        [
          chunk({ role: "assistant", content: "" }),
          { delay: 40 },
          chunk({ content: "pong" }),
          chunk({}, "stop"),
          "data: [DONE]\n\n",
        ],
        signal,
      );
      r.headers.set("x-request-id", "req-123");
      return r;
    });
    const m = await streamGateway("groq", "groq/openai/gpt-oss-20b", prompt, cfg);
    expect(m.ok).toBe(true);
    expect([m.requestId, m.finishReason, m.answerChars, m.answeringModel]).toEqual([
      "req-123",
      "stop",
      4,
      "groq/m",
    ]);
    expect((m.ttftMs ?? 0) - (m.ttfbMs ?? 0)).toBeGreaterThanOrEqual(30); // empty role chunk is not TTFT
    expect(m.totalMs ?? 0).toBeGreaterThanOrEqual(m.ttftMs ?? 0);
    expect(calls[0]?.url).toBe("http://gw.test/v1/chat/completions");
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${cfg.apiKey}`);
    expect(calls[0]?.body).toEqual({
      model: "groq/openai/gpt-oss-20b",
      messages: prompt.messages,
      max_tokens: 64,
      temperature: 0,
      stream: true,
    });
  });

  it("reports a gateway JSON error (e.g. 503) as http with the status", async () => {
    mockFetch(
      () =>
        new Response(JSON.stringify({ error: { message: "gemini returned HTTP 503" } }), {
          status: 503,
        }),
    );
    const m = await streamGateway("gemini", "gemini/x", prompt, cfg);
    expect([m.ok, m.errorKind, m.httpStatus]).toEqual([false, "http", 503]);
    expect(m.errorMessage).toContain("503");
  });

  it("reports an in-band error event, or a missing [DONE], as bad_stream", async () => {
    mockFetch((_c, s) =>
      streamingResponse([chunk({ content: "a" }), sse({ error: { message: "boom" } })], s),
    );
    expect((await streamGateway("groq", "g", prompt, cfg)).errorKind).toBe("bad_stream");
    mockFetch((_c, s) => streamingResponse([chunk({ content: "a" })], s));
    const m = await streamGateway("groq", "g", prompt, cfg);
    expect([m.errorKind, m.errorMessage]).toEqual(["bad_stream", "stream ended without [DONE]"]);
  });

  it("reports a stall as timeout and a refused connection as network", async () => {
    mockFetch((_c, s) => streamingResponse([chunk({ content: "a" }), { hang: true }], s));
    expect((await streamGateway("groq", "g", prompt, { ...cfg, timeoutMs: 100 })).errorKind).toBe(
      "timeout",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("fetch failed"))),
    );
    expect((await streamGateway("groq", "g", prompt, cfg)).errorKind).toBe("network");
  });

  it("never puts the gateway key in an error message", async () => {
    mockFetch(() => new Response(`bad key ${cfg.apiKey}`, { status: 401 }));
    expect((await streamGateway("groq", "g", prompt, cfg)).errorMessage).not.toContain(cfg.apiKey);
  });
});

describe("summarizeOverhead", () => {
  let seq = 0;
  const row = (
    side: "direct" | "gateway",
    pair: number | null,
    over: Partial<OverheadRow> = {},
  ): OverheadRow => ({
    runId: "r",
    seq: seq++,
    warmup: pair === null,
    rep: 1,
    promptId: "s01",
    category: "short",
    startedAt: "x",
    provider: "groq",
    requestedModel: "m",
    ok: true,
    httpStatus: 200,
    errorKind: null,
    errorMessage: null,
    ttfbMs: 100,
    ttftMs: 120,
    totalMs: 200,
    answeringModel: "m",
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    finishReason: "stop",
    answerChars: 4,
    side,
    pair,
    requestId: side === "gateway" ? `g${String(pair)}` : null,
    ...over,
  });

  it("computes paired gateway-minus-direct deltas, skipping warm-ups and failed pairs", () => {
    const rows = [
      row("direct", null, { totalMs: 9999 }),
      row("gateway", null, { totalMs: 9999 }),
      // pair 0: +5 total, +2 ttfb
      row("direct", 0, { ttfbMs: 100, totalMs: 200 }),
      row("gateway", 0, { ttfbMs: 102, totalMs: 205 }),
      // pair 1: gateway happened to be faster: -10 total
      row("gateway", 1, { ttfbMs: 98, totalMs: 190 }),
      row("direct", 1, { ttfbMs: 100, totalMs: 200 }),
      // pair 2: direct failed -> excluded from deltas, counted as a direct failure
      row("direct", 2, { ok: false, errorKind: "http", httpStatus: 503, ttfbMs: null, totalMs: 5 }),
      row("gateway", 2, { ttfbMs: 100, totalMs: 300 }),
    ];
    const server = [
      { requestId: "g0", status: 200, gatewayOverheadMs: 1.5 },
      { requestId: "g1", status: 200, gatewayOverheadMs: 2.5 },
      { requestId: "g2", status: 200, gatewayOverheadMs: 0.5 },
    ];
    const s = summarizeOverhead(rows, server);
    const g = s.providers[0];
    expect(g?.pairs).toBe(2);
    expect(g?.totalDelta).toEqual({ n: 2, p50: -10, p95: 5 });
    expect(g?.ttfbDelta).toEqual({ n: 2, p50: -2, p95: 2 });
    expect(g?.direct).toMatchObject({ attempted: 3, ok: 2, failures: { "http 503": 1 } });
    expect(g?.gateway).toMatchObject({ attempted: 3, ok: 3 });
    expect(g?.server).toEqual({ n: 3, p50: 1.5, p95: 2.5 });
  });

  it("refuses rows from more than one run", () => {
    expect(() =>
      summarizeOverhead([row("direct", 0), row("gateway", 0, { runId: "other" })]),
    ).toThrow(/one run/);
  });
});
