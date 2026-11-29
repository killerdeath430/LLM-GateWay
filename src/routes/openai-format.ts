/**
 * Conversions between the gateway's internal types and OpenAI's Chat Completions format.
 * Caller: src/routes/chat-completions.ts. Streaming chunks (1.6) will be added here too.
 */
import { randomUUID } from "node:crypto";
import type { ResolvedModel } from "../config/models.js";
import type { ChatRequest, ChatResponse, FinishReason } from "../core/types.js";
import type { ValidatedChatBody } from "./chat-validation.js";

/** Validated body + resolved model -> the request an adapter receives. */
export function toChatRequest(body: ValidatedChatBody, target: ResolvedModel): ChatRequest {
  const req: ChatRequest = {
    requestedModel: body.model,
    provider: target.provider,
    providerModel: target.providerModel,
    messages: body.messages,
  };
  // Copy only what the client set, so each provider applies its own defaults otherwise.
  if (body.temperature !== undefined) req.temperature = body.temperature;
  if (body.topP !== undefined) req.topP = body.topP;
  if (body.maxTokens !== undefined) req.maxTokens = body.maxTokens;
  if (body.stop !== undefined) req.stop = body.stop;
  return req;
}

export type OpenAIFinishReason = "stop" | "length" | "content_filter";

/**
 * OpenAI clients only know stop, length, content_filter (and tool_calls, which this gateway
 * never produces). A rare provider-specific "other" is reported as "stop": the answer did end,
 * and inventing a value would break strict OpenAI clients.
 */
export function toOpenAIFinish(reason: FinishReason): OpenAIFinishReason {
  return reason === "other" ? "stop" : reason;
}

export interface OpenAIChatCompletion {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: {
    index: 0;
    message: { role: "assistant"; content: string };
    finish_reason: OpenAIFinishReason;
  }[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    completion_tokens_details?: { reasoning_tokens: number };
  };
}

/**
 * Adapter result -> OpenAI response body.
 *   - `model` is "<provider>/<model that actually answered>", so a client can always see which
 *     provider served it, even when it asked for an alias or the provider redirected.
 *   - `usage` is omitted when the provider reported none: the gateway never shows estimated
 *     counts as if the provider had reported them (estimates are for logs, Unit 1.7).
 */
export function toChatCompletion(
  res: ChatResponse,
  target: ResolvedModel,
  now: Date = new Date(),
): OpenAIChatCompletion {
  const out: OpenAIChatCompletion = {
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(now.getTime() / 1000),
    model: `${target.provider}/${res.model}`,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: res.content },
        finish_reason: toOpenAIFinish(res.finishReason),
      },
    ],
  };
  if (res.usage) {
    out.usage = {
      prompt_tokens: res.usage.inputTokens,
      completion_tokens: res.usage.outputTokens,
      total_tokens: res.usage.inputTokens + res.usage.outputTokens,
    };
    if (res.usage.reasoningTokens !== null) {
      out.usage.completion_tokens_details = { reasoning_tokens: res.usage.reasoningTokens };
    }
  }
  return out;
}
