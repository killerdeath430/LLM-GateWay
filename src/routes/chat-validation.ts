/**
 * Validates a POST /v1/chat/completions body against the gateway's documented subset of the
 * OpenAI Chat Completions API.
 *
 * Caller: src/routes/chat-completions.ts. Output goes to alias resolution (Unit 1.4), which turns
 * it into a ChatRequest (src/core/types.ts).
 *
 * Rules:
 *   - Supported fields only: model, messages, temperature, top_p, max_tokens, stop, stream.
 *     Anything else is a 400 naming the field. Nothing is ever silently dropped, because a client
 *     that sends e.g. `tools` must not be led to believe tools were used.
 *   - `null` on an optional field means "use the default" (OpenAI accepts this, and some
 *     clients send explicit nulls). `model` and `messages` can't be null.
 *   - Every failure throws GatewayError("invalid_request") with `param` set to the exact field,
 *     e.g. "messages[2].role", so the client can see what to fix.
 *
 * Hand-written on purpose: Fastify's built-in schema validation strips unknown fields by
 * default (the opposite of the rule above) and its messages are generic.
 */
import { GatewayError } from "../core/errors.js";
import type { ChatMessage, Role } from "../core/types.js";

/** A body that passed validation. Optional fields are absent when the client didn't set them. */
export interface ValidatedChatBody {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stop?: string[];
  stream: boolean;
}

const SUPPORTED = new Set([
  "model",
  "messages",
  "temperature",
  "top_p",
  "max_tokens",
  "stop",
  "stream",
]);
const TOOL_FIELDS = new Set(["tools", "tool_choice", "functions", "function_call"]);
const ROLES: readonly Role[] = ["system", "user", "assistant"];
const MAX_STOP = 4; // OpenAI's limit

function invalid(message: string, param?: string): GatewayError {
  return new GatewayError("invalid_request", message, param === undefined ? {} : { param });
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

const describe = (x: unknown): string =>
  x === null ? "null" : Array.isArray(x) ? "array" : typeof x;

/** A finite number within [min, max], or undefined when absent/null. */
function numberIn(body: Record<string, unknown>, field: string, min: number, max: number) {
  const v = body[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw invalid(`${field} must be a number, got ${describe(v)}`, field);
  }
  if (v < min || v > max) {
    throw invalid(
      `${field} must be between ${String(min)} and ${String(max)}, got ${String(v)}`,
      field,
    );
  }
  return v;
}

function parseMessage(x: unknown, i: number): ChatMessage {
  const at = `messages[${String(i)}]`;
  if (!isObject(x)) throw invalid(`${at} must be an object, got ${describe(x)}`, at);
  for (const key of Object.keys(x)) {
    if (key !== "role" && key !== "content") {
      throw invalid(`${at}.${key} is not supported (only role and content)`, `${at}.${key}`);
    }
  }
  const { role, content } = x;
  if (role === "tool" || role === "function") {
    throw invalid(
      `${at}.role "${role}" is not supported: tool calling is not supported`,
      `${at}.role`,
    );
  }
  if (typeof role !== "string" || !(ROLES as readonly string[]).includes(role)) {
    throw invalid(`${at}.role must be one of ${ROLES.join(", ")}`, `${at}.role`);
  }
  if (typeof content !== "string") {
    const hint = Array.isArray(content) ? " (multi-part/image content is not supported)" : "";
    throw invalid(
      `${at}.content must be a string, got ${describe(content)}${hint}`,
      `${at}.content`,
    );
  }
  return { role: role as Role, content };
}

function parseStop(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  const list = typeof v === "string" ? [v] : v;
  if (!Array.isArray(list)) {
    throw invalid(`stop must be a string or an array of strings, got ${describe(v)}`, "stop");
  }
  if (list.length === 0 || list.length > MAX_STOP) {
    throw invalid(
      `stop must have 1 to ${String(MAX_STOP)} entries, got ${String(list.length)}`,
      "stop",
    );
  }
  return list.map((s, i) => {
    if (typeof s !== "string" || s === "") {
      throw invalid(`stop[${String(i)}] must be a non-empty string`, `stop[${String(i)}]`);
    }
    return s;
  });
}

export function validateChatBody(body: unknown): ValidatedChatBody {
  if (!isObject(body)) {
    throw invalid(`request body must be a JSON object, got ${describe(body)}`);
  }

  // Unknown fields first: the most important rule, and the clearest message for the client.
  for (const key of Object.keys(body)) {
    if (TOOL_FIELDS.has(key)) {
      throw invalid(`${key} is not supported: tool calling is not supported by this gateway`, key);
    }
    if (!SUPPORTED.has(key)) {
      throw invalid(`unsupported field: ${key} (supported: ${[...SUPPORTED].join(", ")})`, key);
    }
  }

  const { model, messages } = body;
  if (model === undefined || model === null) throw invalid("model is required", "model");
  if (typeof model !== "string" || model.trim() === "") {
    throw invalid("model must be a non-empty string", "model");
  }

  if (messages === undefined || messages === null) {
    throw invalid("messages is required", "messages");
  }
  if (!Array.isArray(messages)) {
    throw invalid(`messages must be an array, got ${describe(messages)}`, "messages");
  }
  if (messages.length === 0) throw invalid("messages must not be empty", "messages");

  const stream = body.stream ?? false;
  if (typeof stream !== "boolean") {
    throw invalid(`stream must be a boolean, got ${describe(stream)}`, "stream");
  }

  const out: ValidatedChatBody = {
    model,
    messages: messages.map(parseMessage),
    stream,
  };
  const temperature = numberIn(body, "temperature", 0, 2);
  if (temperature !== undefined) out.temperature = temperature;
  const topP = numberIn(body, "top_p", 0, 1);
  if (topP !== undefined) out.topP = topP;

  const mt = body.max_tokens;
  if (mt !== undefined && mt !== null) {
    if (typeof mt !== "number" || !Number.isInteger(mt) || mt < 1) {
      const got = typeof mt === "number" ? String(mt) : describe(mt);
      throw invalid(`max_tokens must be a positive integer, got ${got}`, "max_tokens");
    }
    out.maxTokens = mt;
  }

  const stop = parseStop(body.stop);
  if (stop !== undefined) out.stop = stop;
  return out;
}
