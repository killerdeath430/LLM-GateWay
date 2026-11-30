/**
 * Regression test for the crash found in the Unit 1.7 outage drill: when Postgres terminates an
 * idle pooled connection (as it does on shutdown/restart), pg emits 'error' on the pool, and
 * without a listener that killed the whole gateway process.
 *
 * Reproduces it exactly: pool A opens a connection and leaves it idle; pool B asks Postgres to
 * terminate A's connection (pg_terminate_backend). The process must survive, the error must reach
 * onIdleError, and pool A must keep working with a fresh connection.
 */
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createPool } from "../../src/db.js";

const url = process.env.DATABASE_URL;
const appName = `pool-test-${randomUUID().slice(0, 8)}`;
const idleErrors: Error[] = [];
const poolA = createPool(url, { applicationName: appName, onIdleError: (e) => idleErrors.push(e) });
const poolB = createPool(url);

afterAll(async () => {
  await poolA.end();
  await poolB.end();
});

describe("pool survives Postgres killing its idle connection", () => {
  it("reports the error instead of crashing, then reconnects", async () => {
    await poolA.query("SELECT 1"); // leaves one idle connection in pool A

    const killed = await poolB.query<{ n: number }>(
      "SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity WHERE application_name = $1",
      [appName],
    );
    expect(killed.rows[0]?.n).toBe(1);

    for (let i = 0; i < 50 && idleErrors.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(idleErrors).toHaveLength(1);
    expect(idleErrors[0]?.message).toMatch(/terminat/i);

    // Still usable: the dead connection was discarded and a new one is opened.
    const res = await poolA.query<{ ok: number }>("SELECT 1 AS ok");
    expect(res.rows[0]?.ok).toBe(1);
  });
});
