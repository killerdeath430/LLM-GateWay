/**
 * Loads and validates config/models.yaml: providers (timeouts), the model allowlist, and aliases.
 *
 * Callers: src/index.ts loads it once at startup (a bad file stops the process before it
 * listens); routes use resolveModel() and listModels() on the loaded object.
 *
 * Validation is strict on purpose (fail fast): unknown keys, unknown providers, duplicate models,
 * aliases pointing nowhere or shaped like model ids, and broken YAML all throw ConfigError with
 * the file and the exact entry, e.g. "config/models.yaml: aliases.fast: points to unknown
 * model ...". A typo here should never turn into a confusing runtime 400 or a silent default.
 */
import { readFile } from "node:fs/promises";
import { parse, YAMLParseError } from "yaml";
import { GatewayError } from "../core/errors.js";
import type { ProviderName } from "../core/types.js";

export const PROVIDER_NAMES: readonly ProviderName[] = ["gemini", "groq", "ollama"];

export interface ModelEntry {
  /** "<provider>/<model>", what clients send to pick this model explicitly. */
  id: string;
  provider: ProviderName;
  /** The provider's own model id. */
  model: string;
}

export interface GatewayConfig {
  version: 1;
  /** Per-provider settings, only for providers that have at least one model. */
  providers: Partial<Record<ProviderName, { timeoutMs: number }>>;
  models: ModelEntry[];
  /** alias -> model id */
  aliases: Record<string, string>;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

const ALIAS_NAME = /^[a-z][a-z0-9_-]*$/;

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/** Parses and validates config text. `source` names the file in error messages. */
export function parseConfig(text: string, source = "config"): GatewayConfig {
  const fail = (where: string, msg: string): never => {
    throw new ConfigError(`${source}: ${where ? `${where}: ` : ""}${msg}`);
  };
  const onlyKeys = (obj: Record<string, unknown>, allowed: string[], where: string) => {
    for (const k of Object.keys(obj)) {
      if (!allowed.includes(k)) fail(where, `unknown key "${k}" (allowed: ${allowed.join(", ")})`);
    }
  };

  let raw: unknown;
  try {
    raw = parse(text); // duplicate keys are a parse error by default
  } catch (e) {
    if (e instanceof YAMLParseError) fail("", `invalid YAML: ${e.message.split("\n")[0] ?? ""}`);
    throw e;
  }
  if (!isObject(raw)) return fail("", "must be a YAML mapping (key: value) at the top level");
  onlyKeys(raw, ["version", "providers", "models", "aliases"], "");
  if (raw.version !== 1) fail("version", `must be 1, got ${JSON.stringify(raw.version)}`);

  // models: the allowlist
  if (!Array.isArray(raw.models) || raw.models.length === 0) {
    fail("models", "must be a non-empty list");
  }
  const models: ModelEntry[] = [];
  (raw.models as unknown[]).forEach((m, i) => {
    const where = `models[${String(i)}]`;
    if (!isObject(m)) return fail(where, "must be a mapping with provider and model");
    onlyKeys(m, ["provider", "model"], where);
    if (!PROVIDER_NAMES.includes(m.provider as ProviderName)) {
      fail(
        `${where}.provider`,
        `unknown provider ${JSON.stringify(m.provider)} (expected ${PROVIDER_NAMES.join(", ")})`,
      );
    }
    if (typeof m.model !== "string" || m.model.trim() === "") {
      fail(`${where}.model`, "must be a non-empty string");
    }
    const provider = m.provider as ProviderName;
    const model = m.model as string;
    const id = `${provider}/${model}`;
    if (models.some((x) => x.id === id)) fail(where, `duplicate model ${id}`);
    models.push({ id, provider, model });
  });

  // providers: settings for each provider that has models (and no others)
  if (!isObject(raw.providers)) fail("providers", "must be a mapping of provider -> settings");
  const rawProviders = raw.providers as Record<string, unknown>;
  const providers: GatewayConfig["providers"] = {};
  for (const [name, settings] of Object.entries(rawProviders)) {
    const where = `providers.${name}`;
    if (!PROVIDER_NAMES.includes(name as ProviderName)) {
      fail(where, `unknown provider (expected ${PROVIDER_NAMES.join(", ")})`);
    }
    if (!isObject(settings)) return fail(where, "must be a mapping with timeout_ms");
    onlyKeys(settings, ["timeout_ms"], where);
    const t = settings.timeout_ms;
    if (typeof t !== "number" || !Number.isInteger(t) || t < 1000 || t > 600_000) {
      fail(`${where}.timeout_ms`, "must be an integer between 1000 and 600000");
    }
    providers[name as ProviderName] = { timeoutMs: t as number };
  }
  for (const m of models) {
    if (!providers[m.provider])
      fail("providers", `missing settings for ${m.provider} (used by ${m.id})`);
  }

  // aliases
  const aliases: Record<string, string> = {};
  if (raw.aliases !== undefined && raw.aliases !== null) {
    if (!isObject(raw.aliases)) fail("aliases", "must be a mapping of alias -> model id");
    for (const [alias, target] of Object.entries(raw.aliases as Record<string, unknown>)) {
      const where = `aliases.${alias}`;
      if (!ALIAS_NAME.test(alias)) {
        fail(
          where,
          "alias names must be lowercase letters, digits, - or _ (no /, so they can't look like a model id)",
        );
      }
      if (typeof target !== "string" || !models.some((m) => m.id === target)) {
        fail(
          where,
          `points to unknown model ${JSON.stringify(target)} (known: ${models.map((m) => m.id).join(", ")})`,
        );
      }
      aliases[alias] = target as string;
    }
  }

  return { version: 1, providers, models, aliases };
}

export async function loadConfig(path: string): Promise<GatewayConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    throw new ConfigError(
      `${path}: cannot read file (${(e as NodeJS.ErrnoException).code ?? String(e)})`,
    );
  }
  return parseConfig(text, path);
}

export interface ResolvedModel {
  /** The model id ("<provider>/<model>") the request resolved to. */
  id: string;
  provider: ProviderName;
  providerModel: string;
  timeoutMs: number;
}

/** Alias or exact model id -> provider and model. Anything else is a 400 for the client. */
export function resolveModel(cfg: GatewayConfig, name: string): ResolvedModel {
  const id = cfg.aliases[name] ?? name;
  const entry = cfg.models.find((m) => m.id === id);
  if (!entry) {
    const known = [...Object.keys(cfg.aliases), ...cfg.models.map((m) => m.id)];
    throw new GatewayError(
      "invalid_request",
      `unknown model "${name}". Available: ${known.join(", ")} (see GET /v1/models)`,
      { param: "model" },
    );
  }
  // Validation guarantees settings exist for every provider that has a model.
  const timeoutMs = cfg.providers[entry.provider]?.timeoutMs ?? 60_000;
  return { id: entry.id, provider: entry.provider, providerModel: entry.model, timeoutMs };
}

/** Everything a client may put in `model`: aliases first, then exact ids. */
export function listModels(cfg: GatewayConfig): { id: string; ownedBy: string }[] {
  return [
    ...Object.entries(cfg.aliases).map(([alias, target]) => ({
      id: alias,
      ownedBy: cfg.models.find((m) => m.id === target)?.provider ?? "gateway",
    })),
    ...cfg.models.map((m) => ({ id: m.id, ownedBy: m.provider })),
  ];
}
