/**
 * Ollama adapter (native /api/chat, local server). Implements ProviderAdapter
 * (src/core/adapter.ts).
 *
 * Translation:
 *   - messages pass through as {role, content} (Ollama accepts system/user/assistant)
 *   - temperature, topP, maxTokens, stop -> options.temperature, top_p, num_predict, stop
 *     (only the fields the client set; `options` omitted when empty)
 *   - `stream: false` is always sent: Ollama streams by default
 *   - `keep_alive` keeps the model loaded between requests. Without it a cold load (about 14 s
 *     in Unit 0.4) lands on whichever request comes next. The gateway uses the same value as
 *     the 0.4 baseline so the 1.8 comparison measures the same conditions.
 *   - answer: message.content; a `message.thinking` field (thinking models) is dropped
 *   - finish: done_reason "stop" -> stop, "length" -> length, else other
 *   - usage: prompt_eval_count / eval_count, or null if either is missing
 *
 * Ollama needs no key. Unreachable server -> provider_unavailable ("could not reach ollama");
 * unknown model -> HTTP 404 {"error": "model ... not found"} -> provider_unavailable.
 *
 * complete(): Unit 1.3c. stream(): Unit 1.6a (NDJSON).
 */
import type { ProviderAdapter } from "../core/adapter.js";
import type { ChatRequest, ChatResponse, FinishReason, StreamChunk, Usage } from "../core/types.js";
import { badResponse, ndjsonObjects, openStream, postJson, streamError } from "./http.js";

export const OLLAMA_BASE_URL = "http://127.0.0.1:11434";
export const OLLAMA_KEEP_ALIVE = "30m"; // same as the Unit 0.4 baseline

export interface OllamaConfig {
  baseUrl?: string;
  keepAlive?: string;
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

export function mapOllamaFinish(reason: unknown): FinishReason {
  if (reason === "stop") return "stop";
  if (reason === "length") return "length";
  return "other";
}

function parseUsage(raw: Record<string, unknown>): Usage | null {
  const input = raw.prompt_eval_count;
  const output = raw.eval_count;
  if (typeof input !== "number" || typeof output !== "number") return null;
  return { inputTokens: input, outputTokens: output, reasoningTokens: null };
}

export class OllamaAdapter implements ProviderAdapter {
  readonly provider = "ollama" as const;
  private readonly baseUrl: string;
  private readonly keepAlive: string;

  constructor(cfg: OllamaConfig = {}) {
    this.baseUrl = (cfg.baseUrl ?? OLLAMA_BASE_URL).replace(/\/+$/, "");
    this.keepAlive = cfg.keepAlive ?? OLLAMA_KEEP_ALIVE;
  }

  /** The exact request body sent to Ollama. */
  buildBody(req: ChatRequest): Record<string, unknown> {
    const options: Record<string, unknown> = {};
    if (req.temperature !== undefined) options.temperature = req.temperature;
    if (req.topP !== undefined) options.top_p = req.topP;
    if (req.maxTokens !== undefined) options.num_predict = req.maxTokens;
    if (req.stop !== undefined) options.stop = req.stop;

    const body: Record<string, unknown> = {
      model: req.providerModel,
      messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
      stream: false,
      keep_alive: this.keepAlive,
    };
    if (Object.keys(options).length > 0) body.options = options;
    return body;
  }

  async complete(req: ChatRequest, signal: AbortSignal): Promise<ChatResponse> {
    const raw = await postJson({
      provider: "ollama",
      url: `${this.baseUrl}/api/chat`,
      headers: {},
      body: this.buildBody(req),
      signal,
      secrets: [],
    });

    if (!isObject(raw)) throw badResponse("ollama", "a body that is not an object");
    if (raw.done !== true) throw badResponse("ollama", "an unfinished response (done is not true)");
    const message = raw.message;
    if (!isObject(message) || typeof message.content !== "string") {
      throw badResponse("ollama", "no message.content");
    }
    return {
      model: typeof raw.model === "string" ? raw.model : req.providerModel,
      content: message.content,
      finishReason: mapOllamaFinish(raw.done_reason),
      usage: parseUsage(raw),
    };
  }

  /**
   * Streaming: NDJSON from /api/chat with stream:true, one object per line. message.content
   * pieces are the answer; `message.thinking` is skipped. The final line has done:true with the
   * finish reason and token counts. A stream that ends without done:true may be truncated, so
   * it is provider_bad_response. An {"error": "..."} line means Ollama failed mid-generation.
   */
  async *stream(req: ChatRequest, signal: AbortSignal): AsyncGenerator<StreamChunk> {
    const body = await openStream({
      provider: "ollama",
      url: `${this.baseUrl}/api/chat`,
      headers: {},
      body: { ...this.buildBody(req), stream: true },
      signal,
      secrets: [],
    });

    let model = req.providerModel;
    for await (const line of ndjsonObjects("ollama", body)) {
      if (line.error !== undefined) throw streamError("ollama", line.error, []);
      if (typeof line.model === "string") model = line.model;
      const message = line.message;
      if (isObject(message) && typeof message.content === "string" && message.content !== "") {
        yield { type: "delta", text: message.content };
      }
      if (line.done === true) {
        yield {
          type: "done",
          model,
          finishReason: mapOllamaFinish(line.done_reason),
          usage: parseUsage(line),
        };
        return;
      }
    }
    throw badResponse("ollama", "a stream that ended without done:true");
  }
}
