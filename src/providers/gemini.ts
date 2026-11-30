/**
 * Gemini adapter (native generateContent API). Implements ProviderAdapter (src/core/adapter.ts).
 *
 * Translation (OpenAI-style ChatRequest -> Gemini, and back):
 *   - system messages  -> `systemInstruction` (joined with blank lines; Gemini has one system
 *                         slot, so a system message's position in the conversation is lost)
 *   - user / assistant -> `contents` with role "user" / "model"
 *   - temperature, topP, maxTokens, stop -> generationConfig temperature, topP,
 *                         maxOutputTokens, stopSequences (only the fields the client set)
 *   - answer           -> text of candidates[0].content.parts, skipping `thought: true` parts
 *                         (hidden reasoning) and ignoring `thoughtSignature` blobs
 *   - finishReason     -> STOP -> stop, MAX_TOKENS -> length, safety/recitation stops ->
 *                         content_filter, anything else -> other
 *   - usage            -> input = promptTokenCount; output = candidatesTokenCount +
 *                         thoughtsTokenCount, so it counts reasoning like Groq does and matches
 *                         how Gemini bills; reasoning = thoughtsTokenCount
 *   - model            -> modelVersion (what actually answered; it can differ from the request)
 *
 * Gemini-specific errors:
 *   - An invalid key comes back as HTTP 400 (reason API_KEY_INVALID), not 401, so a classifier
 *     maps it to auth_error before the shared status table would call it invalid_request.
 *   - A prompt blocked by safety filters comes back as 200 with no candidates and a
 *     promptFeedback.blockReason: that is invalid_request (the content was refused).
 *
 * complete(): Unit 1.3b. stream(): Unit 1.6a (streamGenerateContent?alt=sse).
 */
import type { ProviderAdapter } from "../core/adapter.js";
import { type ErrorType, GatewayError } from "../core/errors.js";
import type { ChatRequest, ChatResponse, FinishReason, StreamChunk, Usage } from "../core/types.js";
import { parseSSE } from "../lib/stream-parsers.js";
import { badResponse, openStream, parseJsonEvent, postJson, streamError } from "./http.js";

export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

export interface GeminiConfig {
  apiKey: string | undefined;
  baseUrl?: string;
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/** Gemini finish reasons that mean "a safety or policy filter stopped the answer". */
const GEMINI_FILTERED = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "IMAGE_SAFETY",
]);

export function mapGeminiFinish(reason: unknown): FinishReason {
  if (reason === "STOP") return "stop";
  if (reason === "MAX_TOKENS") return "length";
  if (typeof reason === "string" && GEMINI_FILTERED.has(reason)) return "content_filter";
  return "other"; // e.g. MALFORMED_FUNCTION_CALL, OTHER, or missing
}

/** Gemini reports a bad key as 400 + reason API_KEY_INVALID. Everything else: status table. */
export function classifyGeminiError(status: number, body: unknown): ErrorType | undefined {
  if (status !== 400 || !isObject(body) || !isObject(body.error)) return undefined;
  const { details, message } = body.error;
  const reasons = Array.isArray(details)
    ? details.map((d) => (isObject(d) ? d.reason : undefined))
    : [];
  if (reasons.includes("API_KEY_INVALID")) return "auth_error";
  if (typeof message === "string" && /api key not valid/i.test(message)) return "auth_error";
  return undefined;
}

/** Visible answer text of a candidate: non-thought parts joined; missing parts = "". */
function answerText(candidate: Record<string, unknown>): string {
  const content = candidate.content;
  const parts = isObject(content) && Array.isArray(content.parts) ? content.parts : [];
  return parts
    .filter((p): p is Record<string, unknown> => isObject(p) && p.thought !== true)
    .map((p) => (typeof p.text === "string" ? p.text : ""))
    .join("");
}

/** A prompt refused by safety filters: no candidates, promptFeedback.blockReason set. */
function blockedPrompt(raw: Record<string, unknown>): GatewayError | null {
  const feedback = raw.promptFeedback;
  const reason = isObject(feedback) ? feedback.blockReason : undefined;
  return typeof reason === "string"
    ? new GatewayError("invalid_request", `gemini blocked the prompt (${reason})`, {
        provider: "gemini",
      })
    : null;
}

function parseUsage(u: unknown): Usage | null {
  if (!isObject(u) || typeof u.promptTokenCount !== "number") return null;
  // candidatesTokenCount is omitted when the answer is empty; thoughtsTokenCount when the
  // model did no reasoning. Absent means zero here, not "unknown".
  const answer = typeof u.candidatesTokenCount === "number" ? u.candidatesTokenCount : 0;
  const thoughts = typeof u.thoughtsTokenCount === "number" ? u.thoughtsTokenCount : null;
  return {
    inputTokens: u.promptTokenCount,
    outputTokens: answer + (thoughts ?? 0),
    reasoningTokens: thoughts,
  };
}

export class GeminiAdapter implements ProviderAdapter {
  readonly provider = "gemini" as const;
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;

  constructor(cfg: GeminiConfig) {
    this.apiKey = cfg.apiKey;
    this.baseUrl = cfg.baseUrl ?? GEMINI_BASE_URL;
  }

  /** The exact request body sent to Gemini. */
  buildBody(req: ChatRequest): Record<string, unknown> {
    const system = req.messages.filter((m) => m.role === "system").map((m) => m.content);
    const contents = req.messages
      .filter((m) => m.role !== "system")
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      }));
    if (contents.length === 0) {
      // Gemini rejects a request with only a system instruction; say so clearly ourselves.
      throw new GatewayError(
        "invalid_request",
        "gemini needs at least one user or assistant message, not only system messages",
        { provider: "gemini", param: "messages" },
      );
    }

    const generationConfig: Record<string, unknown> = {};
    if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
    if (req.topP !== undefined) generationConfig.topP = req.topP;
    if (req.maxTokens !== undefined) generationConfig.maxOutputTokens = req.maxTokens;
    if (req.stop !== undefined) generationConfig.stopSequences = req.stop;

    const body: Record<string, unknown> = { contents };
    if (system.length > 0) body.systemInstruction = { parts: [{ text: system.join("\n\n") }] };
    if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;
    return body;
  }

  async complete(req: ChatRequest, signal: AbortSignal): Promise<ChatResponse> {
    if (!this.apiKey) {
      throw new GatewayError("auth_error", "gemini API key is not configured on the gateway", {
        provider: "gemini",
      });
    }
    const body = this.buildBody(req);
    const raw = await postJson({
      provider: "gemini",
      url: `${this.baseUrl}/models/${encodeURIComponent(req.providerModel)}:generateContent`,
      headers: { "x-goog-api-key": this.apiKey }, // header only, never ?key= in the URL
      body,
      signal,
      secrets: [this.apiKey],
      classify: classifyGeminiError,
    });

    if (!isObject(raw)) throw badResponse("gemini", "a body that is not an object");
    const candidate: unknown = Array.isArray(raw.candidates) ? raw.candidates[0] : undefined;
    if (candidate === undefined) {
      throw blockedPrompt(raw) ?? badResponse("gemini", "no candidates");
    }
    if (!isObject(candidate)) throw badResponse("gemini", "a malformed candidate");

    // `content.parts` can be missing (e.g. MAX_TOKENS spent on thinking, or a safety stop):
    // that is an empty answer, not a malformed one.
    return {
      model: typeof raw.modelVersion === "string" ? raw.modelVersion : req.providerModel,
      content: answerText(candidate),
      finishReason: mapGeminiFinish(candidate.finishReason),
      usage: parseUsage(raw.usageMetadata),
    };
  }

  /**
   * Streaming: each SSE event is a partial generateContent response. Text comes from the
   * candidate's non-thought parts (the last event often carries only an empty part with a
   * thoughtSignature, seen in Unit 0.4). Gemini has no [DONE]: the stream is complete only if
   * some event carried a finishReason; without one the answer may be truncated, so it is
   * provider_bad_response. Usage and modelVersion: the last values seen win.
   *
   * Note (Unit 0.4 baseline): this model tends to deliver the whole answer in one burst, so a
   * Gemini "stream" often has a single delta.
   */
  async *stream(req: ChatRequest, signal: AbortSignal): AsyncGenerator<StreamChunk> {
    if (!this.apiKey) {
      throw new GatewayError("auth_error", "gemini API key is not configured on the gateway", {
        provider: "gemini",
      });
    }
    const requestBody = this.buildBody(req);
    const body = await openStream({
      provider: "gemini",
      url: `${this.baseUrl}/models/${encodeURIComponent(req.providerModel)}:streamGenerateContent?alt=sse`,
      headers: { "x-goog-api-key": this.apiKey },
      body: requestBody,
      signal,
      secrets: [this.apiKey],
      classify: classifyGeminiError,
    });

    let model = req.providerModel;
    let finish: FinishReason | null = null;
    let usage: Usage | null = null;
    for await (const data of parseSSE(body)) {
      const event = parseJsonEvent("gemini", data);
      if (event.error !== undefined) throw streamError("gemini", event.error, [this.apiKey]);
      if (typeof event.modelVersion === "string") model = event.modelVersion;
      usage = parseUsage(event.usageMetadata) ?? usage;

      const candidate: unknown = Array.isArray(event.candidates) ? event.candidates[0] : undefined;
      if (candidate === undefined) {
        const blocked = blockedPrompt(event);
        if (blocked) throw blocked;
        continue;
      }
      if (!isObject(candidate)) throw badResponse("gemini", "a malformed candidate");
      const text = answerText(candidate);
      if (text !== "") yield { type: "delta", text };
      if (typeof candidate.finishReason === "string") {
        finish = mapGeminiFinish(candidate.finishReason);
      }
    }
    if (finish === null) throw badResponse("gemini", "a stream that ended without a finishReason");
    yield { type: "done", model, finishReason: finish, usage };
  }
}
