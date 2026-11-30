/** config/prices.yaml validation and exact cost arithmetic (checked by hand). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../src/config/models.js";
import { costUsd, loadPrices, parsePrices } from "../src/config/prices.js";
import { realConfig } from "./helpers/config.js";

const PRICES_PATH = join(import.meta.dirname, "..", "config", "prices.yaml");
const prices = parsePrices(
  readFileSync(PRICES_PATH, "utf8"),
  realConfig.models,
  "config/prices.yaml",
);

describe("the committed config/prices.yaml", () => {
  it("prices every configured model, with a source and a check date", () => {
    expect(Object.keys(prices).sort()).toEqual(realConfig.models.map((m) => m.id).sort());
    for (const p of Object.values(prices)) {
      expect(p.source.length).toBeGreaterThan(0);
      expect(p.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it("holds the prices read from the official pages on 2026-11-30 (in pico-USD per token)", () => {
    expect(prices["groq/openai/gpt-oss-20b"]).toMatchObject({
      inputPico: 75_000,
      outputPico: 300_000,
    });
    expect(prices["gemini/gemini-3.1-flash-lite"]).toMatchObject({
      inputPico: 250_000,
      outputPico: 1_500_000,
    });
    expect(prices["ollama/qwen2.5-coder:7b"]).toMatchObject({ inputPico: 0, outputPico: 0 });
  });

  it("loads from disk the same as parsing", async () => {
    expect(await loadPrices(PRICES_PATH, realConfig.models)).toEqual(prices);
  });
});

describe("costUsd: hand calculations", () => {
  it.each([
    // Groq: 80 x $0.075/M + 30 x $0.30/M = 0.000006 + 0.000009 = 0.000015
    ["groq/openai/gpt-oss-20b", 80, 30, "0.00001500"],
    // Gemini: 17 x $0.25/M + 14 x $1.50/M = 0.00000425 + 0.000021 = 0.00002525
    // (in floating point this sum is 0.000025249999999999997)
    ["gemini/gemini-3.1-flash-lite", 17, 14, "0.00002525"],
    // Ollama: local, free
    ["ollama/qwen2.5-coder:7b", 45, 37, "0.00000000"],
    // Large: 100,000 x $0.075/M + 50,000 x $0.30/M = 0.0075 + 0.015 = 0.0225
    ["groq/openai/gpt-oss-20b", 100_000, 50_000, "0.02250000"],
    // 1234 x $0.075/M = 0.00009255
    ["groq/openai/gpt-oss-20b", 1234, 0, "0.00009255"],
    // Half-up rounding at 8 decimals, where floating point gets it wrong:
    // 1 x $0.075/M = 0.000000075 -> 0.00000008 (float: (7.5e-8).toFixed(8) = "0.00000007")
    ["groq/openai/gpt-oss-20b", 1, 0, "0.00000008"],
    // 3 x $0.075/M = 0.000000225 -> 0.00000023 (float: (2.25e-7).toFixed(8) = "0.00000022")
    ["groq/openai/gpt-oss-20b", 3, 0, "0.00000023"],
    // Just below half: 1 x $0.25/M + 0 = 0.00000025 exactly (no rounding needed)
    ["gemini/gemini-3.1-flash-lite", 1, 0, "0.00000025"],
  ])("%s, %i in / %i out = %s", (model, input, output, expected) => {
    expect(costUsd(prices, model, input, output)).toBe(expected);
  });

  it("returns null for a model without a price", () => {
    expect(costUsd(prices, "groq/unknown", 1, 1)).toBeNull();
  });

  it("formats whole dollars correctly", () => {
    // 10M output tokens on Gemini = $15
    expect(costUsd(prices, "gemini/gemini-3.1-flash-lite", 0, 10_000_000)).toBe("15.00000000");
  });
});

describe("invalid price tables fail with a message naming the entry", () => {
  const models = realConfig.models;
  const entry = (id: string, extra = "") =>
    `  ${id}:\n    input_per_million: 1\n    output_per_million: 2\n    source: x\n    checked: "2026-11-30"\n${extra}`;
  const all = (extra = "") =>
    `version: 1\nprices:\n${entry("groq/openai/gpt-oss-20b", extra)}${entry("gemini/gemini-3.1-flash-lite")}${entry("ollama/qwen2.5-coder:7b")}`;

  it("accepts a complete table", () => {
    expect(Object.keys(parsePrices(all(), models))).toHaveLength(3);
  });

  it.each([
    [
      "missing model",
      all().replace(entry("ollama/qwen2.5-coder:7b"), ""),
      /missing price for ollama\/qwen2\.5-coder:7b/,
    ],
    [
      "unknown model",
      all() + entry("groq/llama-9"),
      /prices\.groq\/llama-9: is not a model in models\.yaml/,
    ],
    [
      "negative price",
      all().replace("input_per_million: 1", "input_per_million: -1"),
      /input_per_million: must be a number >= 0/,
    ],
    [
      "too many decimals",
      all().replace("input_per_million: 1", "input_per_million: 0.0000001"),
      /at most 6 decimal places/,
    ],
    [
      "price as string",
      all().replace("input_per_million: 1", 'input_per_million: "1"'),
      /must be a number/,
    ],
    [
      "no source",
      all().replace("    source: x\n", ""),
      /source: must say where the price came from/,
    ],
    [
      "bad date",
      all().replace('checked: "2026-11-30"', 'checked: "last week"'),
      /checked: must be the date/,
    ],
    ["unknown key", all("    currency: EUR\n"), /unknown key "currency"/],
    ["wrong version", all().replace("version: 1", "version: 2"), /version: must be 1/],
    ["broken YAML", "prices: [", /invalid YAML/],
  ])("%s", (_name, text, message) => {
    expect(() => parsePrices(text, models, "p.yaml")).toThrow(ConfigError);
    expect(() => parsePrices(text, models, "p.yaml")).toThrow(message);
  });
});
