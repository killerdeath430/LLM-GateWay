/**
 * Unit 1.9: the official OpenAI SDK, unmodified, talking to this gateway.
 *
 * The ONLY gateway-specific lines are `baseURL` and `apiKey` below. Everything else is ordinary
 * OpenAI SDK code: the same calls work against api.openai.com.
 *
 * Usage (gateway running: `npm run dev`; key from `npm run create-key`):
 *   GATEWAY_KEY=gw_... npm run example:sdk
 *   GATEWAY_KEY=gw_... MODEL=local npm run example:sdk     (any alias or model id)
 */
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: process.env.GATEWAY_URL ?? "http://127.0.0.1:8080/v1", // was: default (api.openai.com)
  apiKey: process.env.GATEWAY_KEY, // was: OPENAI_API_KEY
});

const model = process.env.MODEL ?? "fast";
const messages = [{ role: "user" as const, content: "Reply with exactly: pong" }];

// 1. What models can I use?
const ids: string[] = [];
for await (const m of client.models.list()) ids.push(m.id);
console.log(`models: ${ids.join(", ")}`);

// 2. Normal (non-streaming) completion.
const completion = await client.chat.completions.create({ model, messages });
console.log(`\nnon-streaming (${completion.model}):`);
console.log(`  answer: ${completion.choices[0]?.message.content ?? ""}`);
console.log(`  finish_reason: ${completion.choices[0]?.finish_reason ?? "?"}`);
console.log(
  `  usage: ${String(completion.usage?.prompt_tokens)} in / ${String(completion.usage?.completion_tokens)} out`,
);

// 3. Streaming completion.
const stream = await client.chat.completions.create({
  model,
  messages,
  stream: true,
});
process.stdout.write(`\nstreaming: `);
let chunks = 0;
let finish: string | null = null;
for await (const chunk of stream) {
  chunks++;
  process.stdout.write(chunk.choices[0]?.delta.content ?? "");
  finish = chunk.choices[0]?.finish_reason ?? finish;
}
console.log(`\n  ${String(chunks)} chunks, finish_reason: ${String(finish)}`);
