/**
 * Replaces global fetch for adapter tests (tests never call real providers). Each call is
 * recorded, and `respond` decides the reply. Remember vi.unstubAllGlobals() in afterEach.
 */
import { vi } from "vitest";
import { bodyStream, type Part } from "./streams.js";

export interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

export function mockFetch(
  respond: (call: Captured, signal: AbortSignal) => Response | Promise<Response>,
): Captured[] {
  const calls: Captured[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init: RequestInit) => {
      const call: Captured = {
        url,
        method: init.method ?? "GET",
        headers: init.headers as Record<string, string>,
        body: typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : null,
      };
      calls.push(call);
      const signal = init.signal ?? new AbortController().signal;
      return Promise.resolve(respond(call, signal));
    }),
  );
  return calls;
}

export const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const textResponse = (status: number, text: string): Response =>
  new Response(text, { status });

/** Never answers; rejects with the abort reason when `signal` fires, as real fetch does. */
export function hangUntilAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => {
      reject(signal.reason as Error);
    });
  });
}

/**
 * A 2xx response whose body arrives in `parts` (strings, {delay}, {hang}), erroring with the
 * abort reason if `signal` fires: like a real streaming fetch.
 */
export const streamingResponse = (parts: Part[], signal: AbortSignal, status = 200): Response =>
  new Response(bodyStream(parts, signal), { status });

/** Splits text into 1-character parts: the worst case for line and event boundaries. */
export const charByChar = (text: string): string[] => Array.from(text);
