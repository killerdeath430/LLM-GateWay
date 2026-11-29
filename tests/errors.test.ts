import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ERROR_TYPES, GatewayError, isGatewayError } from "../src/core/errors.js";

describe("error taxonomy", () => {
  it("is exactly the seven types allowed by request_logs.error_type in the migration", () => {
    const sql = readFileSync(join(import.meta.dirname, "..", "migrations", "001_init.sql"), "utf8");
    const check = /error_type\s+text\s+CHECK\s*\(error_type\s+IN\s*\(([^)]*)\)/i.exec(sql);
    expect(check).not.toBeNull();
    const inDb = [...(check?.[1] ?? "").matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect([...inDb].sort()).toEqual([...ERROR_TYPES].sort());
  });

  it("maps each type to its HTTP status", () => {
    const status = (t: (typeof ERROR_TYPES)[number]) => new GatewayError(t, "x").httpStatus;
    expect(status("invalid_request")).toBe(400);
    expect(status("auth_error")).toBe(401);
    expect(status("provider_rate_limited")).toBe(429);
    expect(status("provider_unavailable")).toBe(503);
    expect(status("provider_timeout")).toBe(504);
    expect(status("provider_bad_response")).toBe(502);
    expect(status("internal_error")).toBe(500);
  });

  it("returns 502, not 401, when a provider rejects the gateway's own key", () => {
    const e = new GatewayError("auth_error", "provider rejected the gateway key", {
      provider: "groq",
      upstreamStatus: 401,
    });
    expect(e.httpStatus).toBe(502);
  });
});

describe("GatewayError", () => {
  it("keeps its fields, defaults the optional ones to null, and chains the cause", () => {
    const cause = new Error("socket hang up");
    const e = new GatewayError("provider_unavailable", "groq is unavailable", {
      provider: "groq",
      upstreamStatus: 503,
      cause,
    });
    expect(e).toBeInstanceOf(Error);
    expect(isGatewayError(e)).toBe(true);
    expect(isGatewayError(cause)).toBe(false);
    expect([e.name, e.type, e.provider, e.upstreamStatus, e.param]).toEqual([
      "GatewayError",
      "provider_unavailable",
      "groq",
      503,
      null,
    ]);
    expect(e.cause).toBe(cause);

    const bare = new GatewayError("internal_error", "boom");
    expect([bare.provider, bare.upstreamStatus, bare.param, bare.cause]).toEqual([
      null,
      null,
      null,
      undefined,
    ]);
  });

  it("renders an OpenAI-style error body", () => {
    const e = new GatewayError("invalid_request", "unsupported field: tools", { param: "tools" });
    expect(e.toResponseBody()).toEqual({
      error: {
        message: "unsupported field: tools",
        type: "invalid_request",
        code: "invalid_request",
        param: "tools",
      },
    });
  });
});
