/**
 * Request logging end to end through the server, with an in-memory sink (no database):
 * the brief's 10 mixed requests -> exactly 10 rows with the right fields, x-request-id matching,
 * /health counters, and "requests still succeed when log writes fail".
 * The same scenario runs against real Postgres in tests/db/request-logs.db.test.ts.
 */
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parsePrices } from "../src/config/prices.js";
import { type LogSink, LogWriter } from "../src/logging/log-writer.js";
import { promptHash, type RequestLogRow } from "../src/logging/request-log.js";
import { buildServer } from "../src/server.js";
import { realConfig } from "./helpers/config.js";
import { fakeAdapters } from "./helpers/fake-adapters.js";
import { testAuth } from "./helpers/key-store.js";
import { expectRow, PROMPT, runMixedRequests } from "./helpers/mixed-requests.js";

const prices = parsePrices(
  readFileSync(join(import.meta.dirname, "..", "config", "prices.yaml"), "utf8"),
  realConfig.models,
);

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

function serve(sink: LogSink) {
  const fakes = fakeAdapters();
  const auth = testAuth();
  const writer = new LogWriter(sink);
  app = buildServer({
    config: realConfig,
    adapters: fakes.adapters,
    keyStore: auth.keyStore,
    requestLog: { writer, prices },
  });
  return { fakes, auth, writer, app };
}

describe("request_logs rows (in-memory sink)", () => {
  it("writes exactly one correct row per request for 10 mixed requests", async () => {
    const rows: RequestLogRow[] = [];
    const s = serve({ insert: (r) => Promise.resolve(void rows.push(r)) });
    const expected = await runMixedRequests(
      s.app,
      s.fakes,
      s.auth.headers.authorization,
      s.auth.keyId,
    );
    await s.writer.flush();

    expect(rows).toHaveLength(10);
    expect(new Set(rows.map((r) => r.request_id)).size).toBe(10);
    for (const e of expected) {
      expectRow(
        rows.find((r) => r.request_id === e.requestId),
        e,
      );
    }
    // Every successful row has timings; overhead never exceeds total.
    for (const r of rows.filter((x) => x.status === 200)) {
      expect(r.latency_total_ms).toBeGreaterThan(0);
      expect(r.ttfb_ms).not.toBeNull();
      expect(r.gateway_overhead_ms ?? Infinity).toBeLessThanOrEqual(r.latency_total_ms ?? 0);
    }
    // Only the prompt's hash is stored, never its text.
    expect(JSON.stringify(rows)).not.toContain(PROMPT);
    expect(rows[0]?.prompt_hash).toBe(promptHash([{ role: "user", content: PROMPT }]));
  });

  it("reports the writer's counters on /health", async () => {
    const s = serve({ insert: () => Promise.resolve() });
    await runMixedRequests(s.app, s.fakes, s.auth.headers.authorization, s.auth.keyId);
    await s.writer.flush();
    const health = await s.app.inject({ method: "GET", url: "/health" });
    expect(health.json()).toEqual({
      status: "ok",
      log_writes: { written: 10, failed: 0, dropped: 0, pending: 0 },
    });
  });

  it("keeps answering when every log write fails, and counts the failures", async () => {
    const s = serve({ insert: () => Promise.reject(new Error("ECONNREFUSED 127.0.0.1:5433")) });
    const expected = await runMixedRequests(
      s.app,
      s.fakes,
      s.auth.headers.authorization,
      s.auth.keyId,
    );
    await s.writer.flush();
    // runMixedRequests already asserted every status (200s still 200) despite the failing sink.
    expect(expected).toHaveLength(10);
    expect(s.writer.stats()).toEqual({ written: 0, failed: 10, dropped: 0, pending: 0 });
  });

  it("does not log /v1/models or /health", async () => {
    const rows: RequestLogRow[] = [];
    const s = serve({ insert: (r) => Promise.resolve(void rows.push(r)) });
    await s.app.inject({ method: "GET", url: "/v1/models", headers: s.auth.headers });
    await s.app.inject({ method: "GET", url: "/health" });
    await s.writer.flush();
    expect(rows).toHaveLength(0);
  });
});
