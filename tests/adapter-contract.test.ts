/**
 * Shows that ProviderAdapter can be implemented as specified, using a fake provider, and that the
 * contract checker catches streams that break the rules. No network.
 */
import { describe, expect, it } from "vitest";
import type { ProviderAdapter } from "../src/core/adapter.js";
import { GatewayError } from "../src/core/errors.js";
import type { ChatRequest, ChatResponse, StreamChunk } from "../src/core/types.js";
import { collectChecked } from "./helpers/adapter-contract.js";

const req: ChatRequest = {
  requestedModel: "fast",
  provider: "groq",
  providerModel: "fake-model",
  messages: [{ role: "user", content: "hi" }],
  maxTokens: 16,
};

/** A fake provider that answers "Hello world" in two pieces, or hangs until aborted. */
class FakeAdapter implements ProviderAdapter {
  readonly provider = "groq" as const;
  constructor(private readonly hang = false) {}

  async complete(r: ChatRequest, signal: AbortSignal): Promise<ChatResponse> {
    let text = "";
    let model = r.providerModel;
    for await (const c of this.stream(r, signal)) {
      if (c.type === "delta") text += c.text;
      else model = c.model;
    }
    return {
      model,
      content: text,
      finishReason: "stop",
      usage: { inputTokens: 3, outputTokens: 2, reasoningTokens: null },
    };
  }

  async *stream(r: ChatRequest, signal: AbortSignal): AsyncGenerator<StreamChunk> {
    if (this.hang) await waitForAbort(signal); // contract rule 4: abort -> timeout or just stop
    yield { type: "delta", text: "Hello" };
    yield { type: "delta", text: " world" };
    yield { type: "done", model: r.providerModel, finishReason: "stop", usage: null };
  }
}

async function waitForAbort(signal: AbortSignal): Promise<never> {
  await new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => {
      resolve();
    });
  });
  const reason: unknown = signal.reason;
  if (reason instanceof DOMException && reason.name === "TimeoutError") {
    throw new GatewayError("provider_timeout", "groq did not answer in time", { provider: "groq" });
  }
  throw reason; // client went away: not a gateway error
}

describe("ProviderAdapter (fake implementation)", () => {
  it("complete() returns a normalized ChatResponse", async () => {
    const res = await new FakeAdapter().complete(req, new AbortController().signal);
    expect(res).toEqual({
      model: "fake-model",
      content: "Hello world",
      finishReason: "stop",
      usage: { inputTokens: 3, outputTokens: 2, reasoningTokens: null },
    });
  });

  it("stream() follows the chunk contract", async () => {
    const { text, done } = await collectChecked(
      new FakeAdapter().stream(req, new AbortController().signal),
    );
    expect(text).toBe("Hello world");
    expect(done.finishReason).toBe("stop");
  });

  it("maps a timeout abort to provider_timeout (504)", async () => {
    const err = await new FakeAdapter(true)
      .complete(req, AbortSignal.timeout(20))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as GatewayError).type).toBe("provider_timeout");
    expect((err as GatewayError).httpStatus).toBe(504);
  });

  it("does not turn a client disconnect into a gateway error", async () => {
    const ac = new AbortController();
    const p = new FakeAdapter(true).complete(req, ac.signal).catch((e: unknown) => e);
    ac.abort();
    const err = await p;
    expect(err).not.toBeInstanceOf(GatewayError);
    expect((err as Error).name).toBe("AbortError");
  });
});

describe("collectChecked catches contract violations", () => {
  async function* chunks(...cs: StreamChunk[]): AsyncGenerator<StreamChunk> {
    for (const c of cs) yield c;
    await Promise.resolve();
  }
  const done: StreamChunk = { type: "done", model: "m", finishReason: "stop", usage: null };

  it("rejects a stream with no done", async () => {
    await expect(collectChecked(chunks({ type: "delta", text: "a" }))).rejects.toThrow(
      /without "done"/,
    );
  });

  it("rejects anything after done", async () => {
    await expect(collectChecked(chunks(done, { type: "delta", text: "a" }))).rejects.toThrow(
      /after "done"/,
    );
    await expect(collectChecked(chunks(done, done))).rejects.toThrow(/after "done"/);
  });

  it("rejects empty deltas", async () => {
    await expect(collectChecked(chunks({ type: "delta", text: "" }, done))).rejects.toThrow(
      /empty delta/,
    );
  });

  it("accepts done with no deltas (an empty answer is still a valid answer)", async () => {
    const r = await collectChecked(chunks({ ...done, finishReason: "length" }));
    expect([r.text, r.done.finishReason]).toEqual(["", "length"]);
  });
});
