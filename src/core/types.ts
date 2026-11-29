/**
 * The gateway's internal request/response types: the one shape every provider is translated
 * into and out of.
 *
 * Flow: route (1.2) validates the OpenAI-format body -> alias resolution (1.4) picks provider and
 * model -> a ChatRequest goes to a ProviderAdapter (src/core/adapter.ts) -> the adapter returns a
 * ChatResponse or StreamChunks -> the route turns those back into OpenAI format.
 *
 * Nothing here is provider-specific. If a field only makes sense for one provider, it belongs in
 * that provider's adapter, not here; that is what keeps Gemini's or Ollama's format from leaking
 * into the routes and logs.
 */

export type ProviderName = "gemini" | "groq" | "ollama";

export type Role = "system" | "user" | "assistant";

/** Text-only messages in Phase 1 (no images, no tool calls). */
export interface ChatMessage {
  role: Role;
  content: string;
}

/**
 * A validated, alias-resolved request, ready for an adapter.
 *
 * Optional sampling fields stay absent when the client didn't send them, so each provider applies
 * its own default instead of one we invent. Whether to stream is not a field here: the route
 * decides by calling adapter.complete() or adapter.stream().
 */
export interface ChatRequest {
  /** What the client asked for (an alias like "fast", or a model id). Echoed in the response. */
  requestedModel: string;
  provider: ProviderName;
  /** The provider's own model id, e.g. "openai/gpt-oss-20b". */
  providerModel: string;
  messages: ChatMessage[];
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  /** Normalized to an array; OpenAI also accepts a single string. */
  stop?: string[];
}

/**
 * Why generation ended. "length" = hit the token cap, which for reasoning models can mean an
 * empty visible answer (seen in the Unit 0.4 baseline). "content_filter" = the provider's
 * safety system stopped the answer. "other" covers any remaining provider-specific reason.
 */
export type FinishReason = "stop" | "length" | "content_filter" | "other";

/**
 * Token counts as reported by the provider. Adapters return `usage: null` when the provider
 * reported nothing; the logging layer (Unit 1.7) then estimates and records
 * token_source = 'estimated', so an estimate can never pass for a reported count.
 */
export interface Usage {
  inputTokens: number;
  /** Includes reasoning tokens when the provider counts them as output (Groq, Gemini). */
  outputTokens: number;
  /** Hidden reasoning tokens, when the provider reports them separately; otherwise null. */
  reasoningTokens: number | null;
}

export interface ChatResponse {
  /** The model the provider says answered (may differ from providerModel if it redirects). */
  model: string;
  /** Visible answer text only; hidden reasoning is never included. May be empty. */
  content: string;
  finishReason: FinishReason;
  usage: Usage | null;
}

/**
 * One event from adapter.stream(): zero or more "delta"s, then exactly one "done", in that order.
 * Empty text deltas are never emitted, so the first delta marks time-to-first-token.
 */
export type StreamChunk =
  | { type: "delta"; text: string }
  | { type: "done"; model: string; finishReason: FinishReason; usage: Usage | null };
