/**
 * Loads config/prices.yaml and computes exact request costs.
 *
 * Callers: src/index.ts loads the table at startup (fail fast, like models.yaml); the request
 * log (src/logging/request-log.ts) calls costUsd() for each row.
 *
 * Exactness: request_logs.cost_usd is numeric(14,8), chosen so summed costs never drift. Doing
 * the arithmetic in floating point would defeat that: 17 x 0.25/1e6 + 14 x 1.5/1e6 comes out
 * as 0.000025249999999999997, and (7.5e-8).toFixed(8) rounds 1 Groq input token to "0.00000007"
 * instead of the half-up "0.00000008" (both checked in node; see tests/prices.test.ts).
 * So prices are stored as integer pico-dollars per token (1e-12 USD; a price per million with up
 * to 6 decimals is an integer in these units), multiplied by integer token counts, and rounded
 * half-up to 8 decimal places only when formatted. The result is a decimal string for Postgres.
 */
import { readFile } from "node:fs/promises";
import { parse, YAMLParseError } from "yaml";
import { ConfigError, type ModelEntry } from "./models.js";

export interface ModelPrice {
  /** Integer pico-USD (1e-12 USD) per input token. */
  inputPico: number;
  /** Integer pico-USD per output token (reasoning tokens included). */
  outputPico: number;
  source: string;
  checked: string;
}

/** model id ("<provider>/<model>") -> price */
export type PriceTable = Record<string, ModelPrice>;

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/** USD per million (up to 6 decimals) -> integer pico-USD per token. */
function toPico(perMillion: number): number | null {
  const pico = perMillion * 1e6; // (USD / 1e6 tokens) * 1e12 pico/USD
  const rounded = Math.round(pico);
  return Math.abs(pico - rounded) < 1e-6 ? rounded : null;
}

/** Parses and validates the price table against the configured models. */
export function parsePrices(
  text: string,
  models: readonly ModelEntry[],
  source = "prices",
): PriceTable {
  const fail = (where: string, msg: string): never => {
    throw new ConfigError(`${source}: ${where ? `${where}: ` : ""}${msg}`);
  };

  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    if (e instanceof YAMLParseError) fail("", `invalid YAML: ${e.message.split("\n")[0] ?? ""}`);
    throw e;
  }
  if (!isObject(raw)) return fail("", "must be a YAML mapping at the top level");
  for (const k of Object.keys(raw)) {
    if (k !== "version" && k !== "prices")
      fail("", `unknown key "${k}" (allowed: version, prices)`);
  }
  if (raw.version !== 1) fail("version", `must be 1, got ${JSON.stringify(raw.version)}`);
  if (!isObject(raw.prices)) return fail("prices", "must be a mapping of model id -> price");

  const known = new Set(models.map((m) => m.id));
  const table: PriceTable = {};
  for (const [id, entry] of Object.entries(raw.prices)) {
    const where = `prices.${id}`;
    if (!known.has(id)) fail(where, "is not a model in models.yaml (stale or misspelled entry)");
    if (!isObject(entry)) return fail(where, "must be a mapping");
    const allowed = ["input_per_million", "output_per_million", "source", "checked"];
    for (const k of Object.keys(entry)) {
      if (!allowed.includes(k)) fail(where, `unknown key "${k}" (allowed: ${allowed.join(", ")})`);
    }
    const pico: Record<string, number> = {};
    for (const k of ["input_per_million", "output_per_million"]) {
      const v = entry[k];
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
        fail(`${where}.${k}`, "must be a number >= 0");
      }
      const p = toPico(v as number);
      if (p === null) fail(`${where}.${k}`, "must have at most 6 decimal places");
      pico[k] = p as number;
    }
    if (typeof entry.source !== "string" || entry.source.trim() === "") {
      fail(`${where}.source`, "must say where the price came from");
    }
    if (typeof entry.checked !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(entry.checked)) {
      fail(`${where}.checked`, 'must be the date the price was checked, as "YYYY-MM-DD"');
    }
    table[id] = {
      inputPico: pico.input_per_million ?? 0,
      outputPico: pico.output_per_million ?? 0,
      source: entry.source as string,
      checked: entry.checked as string,
    };
  }
  for (const m of models) {
    if (!(m.id in table)) fail("prices", `missing price for ${m.id}`);
  }
  return table;
}

export async function loadPrices(path: string, models: readonly ModelEntry[]): Promise<PriceTable> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    throw new ConfigError(
      `${path}: cannot read file (${(e as NodeJS.ErrnoException).code ?? String(e)})`,
    );
  }
  return parsePrices(text, models, path);
}

/**
 * Exact cost in USD as a decimal string with 8 places (rounded half-up), e.g. "0.00012345".
 * Returns null when the model has no price (cannot happen after startup validation).
 */
export function costUsd(
  table: PriceTable,
  modelId: string,
  inputTokens: number,
  outputTokens: number,
): string | null {
  const price = table[modelId];
  if (!price) return null;
  const pico = inputTokens * price.inputPico + outputTokens * price.outputPico;
  // 1e-8 USD = 1e4 pico-USD. Integer math: round half-up at the 8th decimal.
  const units = Math.floor((pico + 5_000) / 10_000);
  const whole = Math.floor(units / 1e8);
  const frac = String(units % 1e8).padStart(8, "0");
  return `${String(whole)}.${frac}`;
}
