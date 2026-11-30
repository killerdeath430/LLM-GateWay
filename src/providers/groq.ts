/**
 * Groq adapter (OpenAI-compatible endpoint). Implements ProviderAdapter (src/core/adapter.ts).
 *
 * Even though Groq speaks OpenAI format, it still goes through an adapter so the gateway never
 * forwards provider JSON untouched: only fields we understand go out, and only normalized types
 * come back. Differences found are recorded in the provider notes:
 *   - Reasoning models (gpt-oss) return hidden reasoning in `message.reasoning`; it is dropped.
 *     `message.content` alone is the answer, and it can be empty or null when the token cap was
 *     spent on reasoning (finish_reason "length", seen in the Unit 0.4 baseline).
 *   - `usage.completion_tokens` already includes reasoning tokens; the split is in
 *     `completion_tokens_details.reasoning_tokens`.
 *
 * complete(): Unit 1.3a. stream(): Unit 1.6a.
 */
import type { ProviderAdapter } from "../core/adapter.js";
import { GatewayError } from "../core/errors.js";
import type { ChatRequest, ChatResponse, FinishReason, StreamChunk, Usage } from "../core/types.js";
import { parseSSE } from "../lib/stream-parsers.js";
import { badResponse, openStream, parseJsonEvent, postJson, streamError } from "./http.js";

export const GROQ_BASE_URL = "https://api.groq.com/openai/v1";

export interface GroqConfig {
  apiKey: string | undefined;
  baseUrl?: string;
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

export function mapGroqFinish(reason: unknown): FinishReason {
  if (reason === "stop") return "stop";
  if (reason === "length") return "length";
  if (reason === "content_filter") return "content_filter";
  return "other"; // e.g. tool_calls (never requested: tools are rejected at validation)
}

function parseUsage(u: unknown): Usage | null {
  if (!isObject(u)) return null;
  const input = u.prompt_tokens;
  const output = u.completion_tokens;
  if (typeof input !== "number" || typeof output !== "number") return null;
  const details = u.completion_tokens_details;
  const reasoning = isObject(details) ? details.reasoning_tokens : undefined;
  return {
    inputTokens: input,
    outputTokens: output,
    reasoningTokens: typeof reasoning === "number" ? reasoning : null,
  };
}

export class GroqAdapter implements ProviderAdapter {
  readonly provider = "groq" as const;
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;

  constructor(cfg: GroqConfig) {
    this.apiKey = cfg.apiKey;
    this.baseUrl = cfg.baseUrl ?? GROQ_BASE_URL;
  }

  /** The exact request body sent to Groq: only fields the client actually set. */
  buildBody(req: ChatRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: req.providerModel,
      messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
      stream: false,
    };
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.topP !== undefined) body.top_p = req.topP;
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    if (req.stop !== undefined) body.stop = req.stop;
    return body;
  }

  async complete(req: ChatRequest, signal: AbortSignal): Promise<ChatResponse> {
    if (!this.apiKey) {
      throw new GatewayError("auth_error", "groq API key is not configured on the gateway", {
        provider: "groq",
      });
    }
    const raw = await postJson({
      provider: "groq",
      url: `${this.baseUrl}/chat/completions`,
      headers: { authorization: `Bearer ${this.apiKey}` }, // header only, never in the URL
      body: this.buildBody(req),
      signal,
      secrets: [this.apiKey],
    });

    if (!isObject(raw)) throw badResponse("groq", "a body that is not an object");
    const choice: unknown = Array.isArray(raw.choices) ? raw.choices[0] : undefined;
    if (!isObject(choice) || !isObject(choice.message)) {
      throw badResponse("groq", "no choices[0].message");
    }
    const content = choice.message.content;
    if (content !== null && content !== undefined && typeof content !== "string") {
      throw badResponse("groq", "a non-string message.content");
    }
    return {
      model: typeof raw.model === "string" ? raw.model : req.providerModel,
      content: content ?? "",
      finishReason: mapGroqFinish(choice.finish_reason),
      usage: parseUsage(raw.usage),
    };
  }

  /**
   * Streaming: SSE from chat/completions with stream:true. Usage is always requested
   * (stream_options.include_usage) because the gateway needs it for logging and cost, whatever
   * the client asked for. Groq sends usage twice with equal values (seen in Unit 0.4); the last
   * one wins. `delta.reasoning` is hidden reasoning and is skipped. The stream must end with
   * [DONE]; without it the answer may be truncated, so it is provider_bad_response.
   */
  async *stream(req: ChatRequest, signal: AbortSignal): AsyncGenerator<StreamChunk> {
    if (!this.apiKey) {
      throw new GatewayError("auth_error", "groq API key is not configured on the gateway", {
        provider: "groq",
      });
    }
    const body = await openStream({
      provider: "groq",
      url: `${this.baseUrl}/chat/completions`,
      headers: { authorization: `Bearer ${this.apiKey}` },
      body: { ...this.buildBody(req), stream: true, stream_options: { include_usage: true } },
      signal,
      secrets: [this.apiKey],
    });

    let model = req.providerModel;
    let finish: FinishReason | null = null;
    let usage: Usage | null = null;
    let sawDone = false;
    for await (const data of parseSSE(body)) {
      if (data === "[DONE]") {
        sawDone = true;
        break;
      }
      const event = parseJsonEvent("groq", data);
      if (event.error !== undefined) throw streamError("groq", event.error, [this.apiKey]);
      if (typeof event.model === "string") model = event.model;
      const xGroq = event.x_groq;
      usage = parseUsage(event.usage ?? (isObject(xGroq) ? xGroq.usage : undefined)) ?? usage;

      const choice: unknown = Array.isArray(event.choices) ? event.choices[0] : undefined;
      if (!isObject(choice)) continue; // e.g. the usage-only event has choices: []
      const delta = choice.delta;
      if (isObject(delta) && typeof delta.content === "string" && delta.content !== "") {
        yield { type: "delta", text: delta.content };
      }
      if (typeof choice.finish_reason === "string") finish = mapGroqFinish(choice.finish_reason);
    }
    if (!sawDone) throw badResponse("groq", "a stream that ended without [DONE]");
    yield { type: "done", model, finishReason: finish ?? "other", usage };
  }
}
