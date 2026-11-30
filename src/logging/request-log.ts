/**
 * Builds one request_logs row (migrations/001_init.sql) from what a request did. Pure: no I/O.
 *
 * Callers: the request-logging hook (Unit 1.7b) collects a RequestRecord during each
 * /v1/chat/completions request and turns it into a row here; the log writer inserts it.
 *
 * Rules (decision D30):
 *   - Tokens: provider-reported usage when available (token_source = 'provider'). If the
 *     provider reported none but a complete answer was received, both counts are estimated at
 *     ~4 characters per token (token_source = 'estimated'), so an estimate is always labelled.
 *     If no complete answer exists (error, disconnect), tokens and cost stay NULL: unknown, not 0.
 *   - Cost: exact decimal from the price table (src/config/prices.ts), for the resolved model.
 *   - Privacy: no prompt or answer text is stored, only prompt_hash = SHA-256 of the messages.
 *   - gateway_overhead_ms = total time - time spent waiting on the provider.
 */
import { createHash } from "node:crypto";
import type { ErrorType } from "../core/errors.js";
import type { ChatMessage, ProviderName, Usage } from "../core/types.js";
import { costUsd, type PriceTable } from "../config/prices.js";

export type TokenSource = "provider" | "estimated";

/** What a request did, collected while it ran. */
export interface RequestRecord {
  requestId: string;
  apiKeyId: string | null;
  /** body.model as sent; null if the body had no usable model string. */
  requestedModel: string | null;
  stream: boolean;
  status: number;
  errorType: ErrorType | null;
  /** The resolved route, once resolveModel succeeded. */
  target: { id: string; provider: ProviderName; providerModel: string } | null;
  /** Model the provider reported answering with (may differ from target.providerModel). */
  answeringModel: string | null;
  usage: Usage | null;
  /** True when the full answer arrived (ChatResponse, or a stream's "done" chunk). */
  completed: boolean;
  /** Length of the visible answer text, for estimation when usage is missing. */
  answerChars: number;
  /** Validated messages; null if validation failed before they were known. */
  messages: ChatMessage[] | null;
  ttfbMs: number | null;
  totalMs: number | null;
  /** Time spent waiting on the provider (adapter call start -> final result). */
  upstreamMs: number | null;
}

/** One request_logs row, column for column. */
export interface RequestLogRow {
  request_id: string;
  api_key_id: string | null;
  requested_model: string;
  provider: ProviderName | null;
  provider_model: string | null;
  stream: boolean;
  status: number;
  error_type: ErrorType | null;
  input_tokens: number | null;
  output_tokens: number | null;
  token_source: TokenSource | null;
  ttfb_ms: number | null;
  latency_total_ms: number | null;
  gateway_overhead_ms: number | null;
  cost_usd: string | null;
  prompt_hash: string | null;
}

/** Rough token estimate: ~4 characters per token for English text (rounded up). */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

/** SHA-256 over the roles and contents, so identical prompts can be grouped without storing them. */
export function promptHash(messages: readonly ChatMessage[]): string {
  const canonical = JSON.stringify(messages.map((m) => [m.role, m.content]));
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function buildLogRow(rec: RequestRecord, prices: PriceTable): RequestLogRow {
  let input: number | null = null;
  let output: number | null = null;
  let source: TokenSource | null = null;
  if (rec.usage) {
    input = rec.usage.inputTokens;
    output = rec.usage.outputTokens;
    source = "provider";
  } else if (rec.completed && rec.messages) {
    const promptChars = rec.messages.reduce((n, m) => n + m.content.length, 0);
    input = estimateTokens(promptChars);
    output = estimateTokens(rec.answerChars);
    source = "estimated";
  }

  return {
    request_id: rec.requestId,
    api_key_id: rec.apiKeyId,
    requested_model: rec.requestedModel ?? "",
    provider: rec.target?.provider ?? null,
    provider_model: rec.answeringModel ?? rec.target?.providerModel ?? null,
    stream: rec.stream,
    status: rec.status,
    error_type: rec.errorType,
    input_tokens: input,
    output_tokens: output,
    token_source: source,
    ttfb_ms: rec.ttfbMs,
    latency_total_ms: rec.totalMs,
    gateway_overhead_ms:
      rec.totalMs !== null && rec.upstreamMs !== null
        ? Math.max(0, rec.totalMs - rec.upstreamMs)
        : null,
    cost_usd:
      rec.target && input !== null && output !== null
        ? costUsd(prices, rec.target.id, input, output)
        : null,
    prompt_hash: rec.messages ? promptHash(rec.messages) : null,
  };
}
