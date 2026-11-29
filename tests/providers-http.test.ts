/** The shared provider HTTP path: status mapping, failure mapping, message safety. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayError } from "../src/core/errors.js";
import { httpError, postJson, redactSecrets, statusToErrorType } from "../src/providers/http.js";
import { hangUntilAbort, jsonResponse, mockFetch, textResponse } from "./helpers/fetch-mock.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const ctx = { provider: "groq" as const, secrets: ["SECRET-KEY-123"] };
const call = (signal: AbortSignal = new AbortController().signal) =>
  postJson({ ...ctx, url: "https://p.test/x", headers: { a: "b" }, body: { q: 1 }, signal });

async function failure(p: Promise<unknown>): Promise<GatewayError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(GatewayError);
  return e as GatewayError;
}

describe("statusToErrorType", () => {
  it.each([
    [400, "invalid_request"],
    [413, "invalid_request"],
    [422, "invalid_request"],
    [401, "auth_error"],
    [403, "auth_error"],
    [404, "provider_unavailable"],
    [408, "provider_timeout"],
    [429, "provider_rate_limited"],
    [500, "provider_unavailable"],
    [502, "provider_unavailable"],
    [503, "provider_unavailable"],
    [504, "provider_unavailable"],
    [418, "provider_bad_response"],
    [302, "provider_bad_response"],
  ])("HTTP %i -> %s", (status, type) => {
    expect(statusToErrorType(status)).toBe(type);
  });
});

describe("postJson", () => {
  it("sends JSON with the given headers and returns the parsed body", async () => {
    const calls = mockFetch(() => jsonResponse(200, { ok: 1 }));
    expect(await call()).toEqual({ ok: 1 });
    expect(calls[0]).toMatchObject({
      url: "https://p.test/x",
      method: "POST",
      headers: { "content-type": "application/json", a: "b" },
      body: { q: 1 },
    });
  });

  it("maps a 429 with the provider's message, status and provider", async () => {
    mockFetch(() => jsonResponse(429, { error: { message: "Rate limit reached for model" } }));
    const e = await failure(call());
    expect([e.type, e.httpStatus, e.upstreamStatus, e.provider]).toEqual([
      "provider_rate_limited",
      429,
      429,
      "groq",
    ]);
    expect(e.message).toBe("groq returned HTTP 429: Rate limit reached for model");
  });

  it("maps a provider 401 to auth_error, returned to the client as 502", async () => {
    mockFetch(() => jsonResponse(401, { error: { message: "Invalid API Key" } }));
    const e = await failure(call());
    expect([e.type, e.httpStatus]).toEqual(["auth_error", 502]);
  });

  it("reads Ollama-style string errors", async () => {
    mockFetch(() => jsonResponse(404, { error: "model 'x' not found" }));
    const e = await failure(call());
    expect([e.type, e.message]).toEqual([
      "provider_unavailable",
      "groq returned HTTP 404: model 'x' not found",
    ]);
  });

  it("never shows a non-JSON error body (e.g. an HTML page)", async () => {
    mockFetch(() => textResponse(502, "<html>internal proxy detail</html>"));
    const e = await failure(call());
    expect(e.type).toBe("provider_unavailable");
    expect(e.message).toBe("groq returned HTTP 502");
  });

  it("redacts keys from provider messages and truncates long ones", async () => {
    const long = `bad key SECRET-KEY-123 and gsk_${"a".repeat(30)} ${"x".repeat(400)}`;
    mockFetch(() => jsonResponse(400, { error: { message: long } }));
    const e = await failure(call());
    expect(e.message).not.toContain("SECRET-KEY-123");
    expect(e.message).not.toContain("gsk_");
    expect(e.message).toContain("bad key *** and ***");
    expect(e.message.length).toBeLessThan(260);
    expect(e.message.endsWith("...")).toBe(true);
  });

  it("maps a non-JSON 2xx body to provider_bad_response", async () => {
    mockFetch(() => textResponse(200, "not json"));
    const e = await failure(call());
    expect([e.type, e.httpStatus]).toEqual(["provider_bad_response", 502]);
  });

  it("maps a refused connection to provider_unavailable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("fetch failed"))),
    );
    const e = await failure(call());
    expect([e.type, e.httpStatus, e.message]).toEqual([
      "provider_unavailable",
      503,
      "could not reach groq",
    ]);
  });

  it("maps our timeout to provider_timeout (504)", async () => {
    mockFetch((_c, signal) => hangUntilAbort(signal));
    const e = await failure(call(AbortSignal.timeout(20)));
    expect([e.type, e.httpStatus]).toEqual(["provider_timeout", 504]);
  });

  it("maps a timeout while reading the body to provider_timeout too", async () => {
    mockFetch(
      (_c, signal) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"partial":'));
              signal.addEventListener("abort", () => {
                controller.error(signal.reason);
              });
            },
          }),
          { status: 200 },
        ),
    );
    const e = await failure(call(AbortSignal.timeout(20)));
    expect(e.type).toBe("provider_timeout");
  });

  it("rethrows a client disconnect unchanged (not a GatewayError)", async () => {
    mockFetch((_c, signal) => hangUntilAbort(signal));
    const ac = new AbortController();
    const p = call(ac.signal).catch((e: unknown) => e);
    ac.abort();
    const e = await p;
    expect(e).not.toBeInstanceOf(GatewayError);
    expect((e as Error).name).toBe("AbortError");
  });

  it("lets a provider-specific classifier override the status table", () => {
    const e = httpError(400, JSON.stringify({ error: { message: "API key not valid" } }), {
      ...ctx,
      classify: (status) => (status === 400 ? "auth_error" : undefined),
    });
    expect([e.type, e.httpStatus]).toEqual(["auth_error", 502]);
  });
});

describe("redactSecrets", () => {
  it("masks exact values and key-shaped strings, ignoring undefined secrets", () => {
    expect(redactSecrets("k=abc123 g=AIzaSyAbcdefghijklmnopqrstuvw", ["abc123", undefined])).toBe(
      "k=*** g=***",
    );
  });
});
