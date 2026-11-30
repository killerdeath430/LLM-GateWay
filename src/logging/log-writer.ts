/**
 * Writes request_logs rows in the background, so logging can never slow down or break a
 * response (brief: "Log writes are asynchronous and never block or fail the response; failed
 * writes are counted").
 *
 *   enqueue(row) : returns immediately, never throws. Rows wait in a bounded in-memory queue.
 *   worker       : one loop inserts rows one at a time, in arrival order.
 *   failures     : counted (and reported through onError), never retried. A row that fails is
 *                  lost; the counter makes the loss visible (GET /health).
 *   full queue   : the new row is dropped and counted, so a long database outage can't grow
 *                  memory without bound.
 *   flush()      : waits until the queue is empty (tests, shutdown).
 *
 * Callers: the request-logging hooks (src/logging/request-hooks.ts) enqueue; src/index.ts
 * creates it with PgLogSink and flushes on shutdown; /health reports stats().
 */
import type pg from "pg";
import type { RequestLogRow } from "./request-log.js";

export interface LogSink {
  insert(row: RequestLogRow): Promise<void>;
}

const COLUMNS = [
  "request_id",
  "api_key_id",
  "requested_model",
  "provider",
  "provider_model",
  "stream",
  "status",
  "error_type",
  "input_tokens",
  "output_tokens",
  "token_source",
  "ttfb_ms",
  "latency_total_ms",
  "gateway_overhead_ms",
  "cost_usd",
  "prompt_hash",
] as const satisfies readonly (keyof RequestLogRow)[];

const INSERT_SQL = `INSERT INTO request_logs (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(
  (_, i) => `$${String(i + 1)}`,
).join(", ")})`;

/** Inserts into request_logs (migrations/001_init.sql). created_at is set by the database. */
export class PgLogSink implements LogSink {
  constructor(private readonly pool: pg.Pool) {}

  async insert(row: RequestLogRow): Promise<void> {
    await this.pool.query(
      INSERT_SQL,
      COLUMNS.map((c) => row[c]),
    );
  }
}

export interface LogWriterStats {
  written: number;
  failed: number;
  dropped: number;
  pending: number;
}

export class LogWriter {
  private readonly queue: RequestLogRow[] = [];
  private running = false;
  private idle: Promise<void> = Promise.resolve();
  private written = 0;
  private failed = 0;
  private dropped = 0;

  constructor(
    private readonly sink: LogSink,
    private readonly opts: { maxQueue?: number; onError?: (err: unknown) => void } = {},
  ) {}

  enqueue(row: RequestLogRow): void {
    if (this.queue.length >= (this.opts.maxQueue ?? 10_000)) {
      this.dropped++;
      return;
    }
    this.queue.push(row);
    if (!this.running) {
      this.running = true;
      this.idle = this.drain();
    }
  }

  private async drain(): Promise<void> {
    // Let the current request finish first: the write happens after the response is out.
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (;;) {
      const row = this.queue.shift();
      if (row === undefined) break;
      try {
        await this.sink.insert(row);
        this.written++;
      } catch (err) {
        this.failed++;
        this.opts.onError?.(err);
      }
    }
    this.running = false;
  }

  /** Resolves once every row enqueued so far has been written or counted as failed. */
  async flush(): Promise<void> {
    while (this.running) await this.idle;
  }

  stats(): LogWriterStats {
    return {
      written: this.written,
      failed: this.failed,
      dropped: this.dropped,
      pending: this.queue.length,
    };
  }
}
