/**
 * The brief's Unit 1.7 check against the real local Postgres (`npm run test:db`):
 *   - 10 mixed requests -> exactly 10 request_logs rows with the right fields,
 *   - cost matches the hand calculation for 3 rows (Groq, Gemini, Ollama),
 *   - with log writes pointed at an unreachable Postgres, requests still succeed and the
 *     failed writes are counted.
 * Uses a real API key from api_keys (so the api_key_id foreign key is exercised) and cleans up
 * only the rows it created.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CachedKeyStore } from "../../src/auth/cached-key-store.js";
import { PgKeyStore } from "../../src/auth/key-store.js";
import { parsePrices } from "../../src/config/prices.js";
import { checkDatabase, createPool } from "../../src/db.js";
import { LogWriter, PgLogSink } from "../../src/logging/log-writer.js";
import type { RequestLogRow } from "../../src/logging/request-log.js";
import { buildServer } from "../../src/server.js";
import { realConfig } from "../helpers/config.js";
import { fakeAdapters } from "../helpers/fake-adapters.js";
import { expectRow, runMixedRequests } from "../helpers/mixed-requests.js";

const url = process.env.DATABASE_URL;
const pool = createPool(url);
const keyStore = new CachedKeyStore(new PgKeyStore(pool), {
  freshMs: 60_000,
  staleIfErrorMs: 3_600_000,
});
const prices = parsePrices(
  readFileSync(join(import.meta.dirname, "..", "..", "config", "prices.yaml"), "utf8"),
  realConfig.models,
);
const label = `test-${randomUUID()}`;
let key = "";
let keyId = "";
const createdIds: string[] = [];

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

beforeAll(async () => {
  await checkDatabase(pool, url);
  const created = await new PgKeyStore(pool).create(label);
  key = created.key;
  keyId = created.stored.id;
});

afterAll(async () => {
  await pool.query("DELETE FROM request_logs WHERE request_id = ANY($1::uuid[])", [createdIds]);
  await pool.query("DELETE FROM api_keys WHERE name = $1", [label]);
  await pool.end();
});

describe("request_logs in real Postgres", () => {
  it("10 mixed requests -> exactly 10 rows with correct fields and hand-checked costs", async () => {
    const fakes = fakeAdapters();
    const writer = new LogWriter(new PgLogSink(pool));
    app = buildServer({
      config: realConfig,
      adapters: fakes.adapters,
      keyStore,
      requestLog: { writer, prices },
    });

    const expected = await runMixedRequests(app, fakes, `Bearer ${key}`, keyId);
    await writer.flush();
    const ids = expected.map((e) => e.requestId);
    createdIds.push(...ids);

    expect(writer.stats()).toEqual({ written: 10, failed: 0, dropped: 0, pending: 0 });
    const res = await pool.query<RequestLogRow & { created_at: Date }>(
      "SELECT * FROM request_logs WHERE request_id = ANY($1::uuid[])",
      [ids],
    );
    expect(res.rows).toHaveLength(10);
    for (const e of expected)
      expectRow(
        res.rows.find((r) => r.request_id === e.requestId),
        e,
      );

    // The brief's hand calculation for 3 rows, read back from the numeric(14,8) column.
    const cost = (name: string) =>
      res.rows.find((r) => r.request_id === expected.find((e) => e.name === name)?.requestId)
        ?.cost_usd;
    expect(cost("fast ok")).toBe("0.00001500"); // 80 x $0.075/M + 30 x $0.30/M
    expect(cost("smart stream ok")).toBe("0.00002525"); // 17 x $0.25/M + 14 x $1.50/M
    expect(cost("local ok")).toBe("0.00000000"); // Ollama is free

    for (const r of res.rows) expect(r.created_at).toBeInstanceOf(Date);
  });

  it("with Postgres unreachable for log writes, requests still succeed and failures are counted", async () => {
    const deadPool = createPool("postgres://gateway:gateway@127.0.0.1:1/gateway");
    try {
      const fakes = fakeAdapters();
      const writer = new LogWriter(new PgLogSink(deadPool));
      app = buildServer({
        config: realConfig,
        adapters: fakes.adapters,
        keyStore,
        requestLog: { writer, prices },
      });
      // runMixedRequests asserts every expected status, so all 10 answered normally.
      const expected = await runMixedRequests(app, fakes, `Bearer ${key}`, keyId);
      await writer.flush();
      expect(expected).toHaveLength(10);
      expect(writer.stats()).toEqual({ written: 0, failed: 10, dropped: 0, pending: 0 });
      const health = await app.inject({ method: "GET", url: "/health" });
      expect(health.json()).toMatchObject({ log_writes: { failed: 10 } });
    } finally {
      await deadPool.end();
    }
  });
});
