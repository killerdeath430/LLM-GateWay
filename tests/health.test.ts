import { afterAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/server.js";
import { realConfig } from "./helpers/config.js";
import { fakeAdapters } from "./helpers/fake-adapters.js";
import { testAuth } from "./helpers/key-store.js";

describe("GET /health", () => {
  const app = buildServer({
    config: realConfig,
    adapters: fakeAdapters().adapters,
    keyStore: testAuth().keyStore,
  });
  afterAll(() => app.close());

  it("returns 200 with status ok", async () => {
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
  });

  it("returns 404 for an unknown route", async () => {
    const res = await app.inject({ method: "GET", url: "/nope" });
    expect(res.statusCode).toBe(404);
  });
});
