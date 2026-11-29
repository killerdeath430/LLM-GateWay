/**
 * Checks rule 5 of the ProviderAdapter contract (src/core/adapter.ts) on a finished stream:
 * non-empty deltas, then exactly one "done", then nothing. The real adapters' tests (1.3, 1.6)
 * run every stream through this.
 */
import type { StreamChunk } from "../../src/core/types.js";

export async function collectChecked(
  stream: AsyncIterable<StreamChunk>,
): Promise<{ text: string; done: Extract<StreamChunk, { type: "done" }> }> {
  let text = "";
  let done: Extract<StreamChunk, { type: "done" }> | undefined;
  for await (const c of stream) {
    if (done) throw new Error(`contract: chunk after "done" (${c.type})`);
    if (c.type === "done") {
      done = c;
      continue;
    }
    if (c.text === "") throw new Error("contract: empty delta");
    text += c.text;
  }
  if (!done) throw new Error('contract: stream ended without "done"');
  return { text, done };
}
