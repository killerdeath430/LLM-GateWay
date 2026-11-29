import { describe, expect, it } from "vitest";
import { GatewayError } from "../src/core/errors.js";
import { validateChatBody } from "../src/routes/chat-validation.js";

const ok = { model: "fast", messages: [{ role: "user", content: "hi" }] };

/** Runs the validator and returns the GatewayError it throws (fails the test if it doesn't). */
function rejectOf(body: unknown): GatewayError {
  try {
    validateChatBody(body);
  } catch (e) {
    expect(e).toBeInstanceOf(GatewayError);
    return e as GatewayError;
  }
  throw new Error("expected validateChatBody to throw");
}

describe("validateChatBody: valid requests", () => {
  it("accepts the minimal body and defaults stream to false", () => {
    expect(validateChatBody(ok)).toEqual({
      model: "fast",
      messages: [{ role: "user", content: "hi" }],
      stream: false,
    });
  });

  it("accepts every supported field and normalizes names and stop", () => {
    const v = validateChatBody({
      model: "smart",
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "user", content: "" },
      ],
      temperature: 0,
      top_p: 1,
      max_tokens: 64,
      stop: "END",
      stream: true,
    });
    expect(v).toEqual({
      model: "smart",
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "user", content: "" },
      ],
      temperature: 0,
      topP: 1,
      maxTokens: 64,
      stop: ["END"],
      stream: true,
    });
  });

  it("treats null optional fields as absent (provider default)", () => {
    const v = validateChatBody({
      ...ok,
      temperature: null,
      top_p: null,
      max_tokens: null,
      stop: null,
      stream: null,
    });
    expect(v).toEqual({ ...ok, stream: false });
    expect("temperature" in v).toBe(false);
  });
});

describe("validateChatBody: rejected requests (400 invalid_request, specific message and param)", () => {
  const cases: [string, unknown, RegExp, string | null][] = [
    ["non-object body", [1, 2], /body must be a JSON object, got array/, null],
    ["missing body", undefined, /body must be a JSON object, got undefined/, null],
    ["unknown field", { ...ok, n: 2 }, /unsupported field: n/, "n"],
    ["tools", { ...ok, tools: [] }, /tools is not supported: tool calling/, "tools"],
    ["tool_choice", { ...ok, tool_choice: "auto" }, /tool calling/, "tool_choice"],
    ["missing model", { messages: ok.messages }, /model is required/, "model"],
    ["empty model", { ...ok, model: "  " }, /model must be a non-empty string/, "model"],
    ["numeric model", { ...ok, model: 4 }, /model must be a non-empty string/, "model"],
    ["missing messages", { model: "fast" }, /messages is required/, "messages"],
    [
      "messages not array",
      { ...ok, messages: "hi" },
      /messages must be an array, got string/,
      "messages",
    ],
    ["empty messages", { ...ok, messages: [] }, /messages must not be empty/, "messages"],
    [
      "message not object",
      { ...ok, messages: ["hi"] },
      /messages\[0\] must be an object/,
      "messages[0]",
    ],
    [
      "bad role",
      { ...ok, messages: [{ role: "developer", content: "x" }] },
      /messages\[0\]\.role must be one of system, user, assistant/,
      "messages[0].role",
    ],
    [
      "tool role",
      { ...ok, messages: [...ok.messages, { role: "tool", content: "x" }] },
      /messages\[1\]\.role "tool" is not supported/,
      "messages[1].role",
    ],
    [
      "array content",
      { ...ok, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] },
      /content must be a string, got array \(multi-part\/image content/,
      "messages[0].content",
    ],
    [
      "missing content",
      { ...ok, messages: [{ role: "user" }] },
      /messages\[0\]\.content must be a string, got undefined/,
      "messages[0].content",
    ],
    [
      "extra key in a message",
      { ...ok, messages: [{ role: "user", content: "hi", name: "bob" }] },
      /messages\[0\]\.name is not supported/,
      "messages[0].name",
    ],
    [
      "temperature as string",
      { ...ok, temperature: "0.5" },
      /temperature must be a number, got string/,
      "temperature",
    ],
    [
      "temperature too high",
      { ...ok, temperature: 2.5 },
      /temperature must be between 0 and 2/,
      "temperature",
    ],
    ["top_p negative", { ...ok, top_p: -0.1 }, /top_p must be between 0 and 1/, "top_p"],
    [
      "max_tokens zero",
      { ...ok, max_tokens: 0 },
      /max_tokens must be a positive integer, got 0/,
      "max_tokens",
    ],
    [
      "max_tokens fractional",
      { ...ok, max_tokens: 1.5 },
      /max_tokens must be a positive integer/,
      "max_tokens",
    ],
    [
      "max_tokens string",
      { ...ok, max_tokens: "10" },
      /max_tokens must be a positive integer, got string/,
      "max_tokens",
    ],
    ["stop number", { ...ok, stop: 5 }, /stop must be a string or an array/, "stop"],
    [
      "stop too many",
      { ...ok, stop: ["a", "b", "c", "d", "e"] },
      /stop must have 1 to 4 entries, got 5/,
      "stop",
    ],
    ["stop empty array", { ...ok, stop: [] }, /stop must have 1 to 4 entries, got 0/, "stop"],
    [
      "stop empty string",
      { ...ok, stop: ["a", ""] },
      /stop\[1\] must be a non-empty string/,
      "stop[1]",
    ],
    [
      "stream as string",
      { ...ok, stream: "true" },
      /stream must be a boolean, got string/,
      "stream",
    ],
  ];

  it.each(cases)("%s", (_name, body, message, param) => {
    const e = rejectOf(body);
    expect(e.type).toBe("invalid_request");
    expect(e.httpStatus).toBe(400);
    expect(e.message).toMatch(message);
    expect(e.param).toBe(param);
  });

  it("reports an unsupported field before anything else is checked", () => {
    expect(rejectOf({ tools: [] }).param).toBe("tools"); // model and messages also missing
  });
});
