/** LogWriter: background writes, failures counted, bounded queue, never throws to the caller. */
import { describe, expect, it } from "vitest";
import { type LogSink, LogWriter } from "../src/logging/log-writer.js";
import type { RequestLogRow } from "../src/logging/request-log.js";

const row = (id: string): RequestLogRow => ({
  request_id: id,
  api_key_id: null,
  requested_model: "fast",
  provider: "groq",
  provider_model: "openai/gpt-oss-20b",
  stream: false,
  status: 200,
  error_type: null,
  input_tokens: 1,
  output_tokens: 1,
  token_source: "provider",
  ttfb_ms: 1,
  latency_total_ms: 1,
  gateway_overhead_ms: 0,
  cost_usd: "0.00000038",
  prompt_hash: null,
});

class MemorySink implements LogSink {
  rows: string[] = [];
  failIds = new Set<string>();
  insert(r: RequestLogRow): Promise<void> {
    if (this.failIds.has(r.request_id)) return Promise.reject(new Error("db down"));
    this.rows.push(r.request_id);
    return Promise.resolve();
  }
}

describe("LogWriter", () => {
  it("returns immediately and writes in the background, in order", async () => {
    const sink = new MemorySink();
    const w = new LogWriter(sink);
    w.enqueue(row("a"));
    w.enqueue(row("b"));
    expect(sink.rows).toEqual([]); // nothing written synchronously
    await w.flush();
    expect(sink.rows).toEqual(["a", "b"]);
    expect(w.stats()).toEqual({ written: 2, failed: 0, dropped: 0, pending: 0 });
  });

  it("counts failed writes, reports them, and keeps going", async () => {
    const sink = new MemorySink();
    sink.failIds.add("b");
    const errors: unknown[] = [];
    const w = new LogWriter(sink, { onError: (e) => errors.push(e) });
    for (const id of ["a", "b", "c"]) w.enqueue(row(id));
    await w.flush();
    expect(sink.rows).toEqual(["a", "c"]);
    expect(w.stats()).toMatchObject({ written: 2, failed: 1 });
    expect(errors).toHaveLength(1);
  });

  it("drops (and counts) rows when the queue is full", async () => {
    const sink = new MemorySink();
    const w = new LogWriter(sink, { maxQueue: 2 });
    for (const id of ["a", "b", "c", "d"]) w.enqueue(row(id));
    await w.flush();
    expect(sink.rows).toEqual(["a", "b"]);
    expect(w.stats()).toEqual({ written: 2, failed: 0, dropped: 2, pending: 0 });
  });

  it("never throws to the caller, even if the sink throws synchronously", async () => {
    const w = new LogWriter({
      insert: () => {
        throw new Error("sync boom");
      },
    });
    expect(() => {
      w.enqueue(row("a"));
    }).not.toThrow();
    await w.flush();
    expect(w.stats().failed).toBe(1);
  });

  it("keeps writing rows enqueued after an earlier batch finished", async () => {
    const sink = new MemorySink();
    const w = new LogWriter(sink);
    w.enqueue(row("a"));
    await w.flush();
    w.enqueue(row("b"));
    await w.flush();
    expect(sink.rows).toEqual(["a", "b"]);
  });
});
