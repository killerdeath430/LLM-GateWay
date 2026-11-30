/** config/models.yaml loading, validation (fail fast), alias resolution, and startup behaviour. */
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ConfigError,
  listModels,
  loadConfig,
  parseConfig,
  resolveModel,
} from "../src/config/models.js";
import { GatewayError } from "../src/core/errors.js";
import { CONFIG_PATH, realConfig } from "./helpers/config.js";

describe("the committed config/models.yaml", () => {
  it.each([
    ["fast", "groq", "openai/gpt-oss-20b", 60_000],
    ["smart", "gemini", "gemini-3.1-flash-lite", 60_000],
    ["local", "ollama", "qwen2.5-coder:7b", 120_000],
  ])("alias %s resolves to %s / %s", (alias, provider, model, timeoutMs) => {
    expect(resolveModel(realConfig, alias)).toEqual({
      id: `${provider}/${model}`,
      provider,
      providerModel: model,
      timeoutMs,
    });
  });

  it("resolves exact model ids, including a model id that itself contains a slash", () => {
    expect(resolveModel(realConfig, "groq/openai/gpt-oss-20b").providerModel).toBe(
      "openai/gpt-oss-20b",
    );
    expect(resolveModel(realConfig, "ollama/qwen2.5-coder:7b").provider).toBe("ollama");
  });

  it.each(["gpt-4o", "groq/llama-3", "openai/gpt-oss-20b", "FAST", ""])(
    "rejects unknown model %j with a 400 that lists what is available",
    (name) => {
      let err: unknown;
      try {
        resolveModel(realConfig, name);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(GatewayError);
      const e = err as GatewayError;
      expect([e.type, e.httpStatus, e.param]).toEqual(["invalid_request", 400, "model"]);
      expect(e.message).toContain("fast, smart, local");
    },
  );

  it("lists aliases first, then exact ids, with their owning provider", () => {
    expect(listModels(realConfig)).toEqual([
      { id: "fast", ownedBy: "groq" },
      { id: "smart", ownedBy: "gemini" },
      { id: "local", ownedBy: "ollama" },
      { id: "groq/openai/gpt-oss-20b", ownedBy: "groq" },
      { id: "gemini/gemini-3.1-flash-lite", ownedBy: "gemini" },
      { id: "ollama/qwen2.5-coder:7b", ownedBy: "ollama" },
    ]);
  });

  it("loads from disk the same as parsing", async () => {
    expect(await loadConfig(CONFIG_PATH)).toEqual(realConfig);
  });
});

describe("invalid configs fail with a message naming the entry", () => {
  const good = `
version: 1
providers:
  groq: { timeout_ms: 60000 }
models:
  - { provider: groq, model: m1 }
aliases:
  fast: groq/m1
`;
  it("accepts the minimal good config", () => {
    expect(parseConfig(good).aliases).toEqual({ fast: "groq/m1" });
  });

  const cases: [string, string, RegExp][] = [
    ["broken YAML", "version: 1\nmodels: [", /invalid YAML/],
    ["duplicate key", good + "aliases:\n  x: groq/m1\n", /invalid YAML/],
    ["top level is a list", "- a\n- b\n", /must be a YAML mapping/],
    ["unknown top-level key", good + "extra: 1\n", /unknown key "extra"/],
    ["wrong version", good.replace("version: 1", "version: 2"), /version: must be 1/],
    [
      "no models",
      good
        .replace("  - { provider: groq, model: m1 }", "  []")
        .replace("models:\n  []", "models: []"),
      /models: must be a non-empty list/,
    ],
    [
      "unknown provider",
      good.replace("{ provider: groq, model: m1 }", "{ provider: openai, model: m1 }"),
      /models\[0\]\.provider: unknown provider "openai"/,
    ],
    [
      "empty model",
      good.replace("model: m1", 'model: ""'),
      /models\[0\]\.model: must be a non-empty string/,
    ],
    [
      "unknown model key",
      good.replace("model: m1 }", "model: m1, price: 1 }"),
      /models\[0\]: unknown key "price"/,
    ],
    [
      "duplicate model",
      good.replace(
        "  - { provider: groq, model: m1 }",
        "  - { provider: groq, model: m1 }\n  - { provider: groq, model: m1 }",
      ),
      /duplicate model groq\/m1/,
    ],
    [
      "missing provider settings",
      good
        .replace("  groq: { timeout_ms: 60000 }", "  {}")
        .replace("providers:\n  {}", "providers: {}"),
      /providers: missing settings for groq/,
    ],
    [
      "unknown provider settings",
      good.replace(
        "  groq: { timeout_ms: 60000 }",
        "  groq: { timeout_ms: 60000 }\n  azure: { timeout_ms: 1000 }",
      ),
      /providers\.azure: unknown provider/,
    ],
    [
      "timeout too small",
      good.replace("60000", "5"),
      /providers\.groq\.timeout_ms: must be an integer between/,
    ],
    ["timeout as string", good.replace("60000", '"60s"'), /timeout_ms: must be an integer/],
    [
      "alias to nowhere",
      good.replace("fast: groq/m1", "fast: groq/m2"),
      /aliases\.fast: points to unknown model "groq\/m2"/,
    ],
    [
      "alias shaped like an id",
      good.replace("fast: groq/m1", "groq/x: groq/m1"),
      /aliases\.groq\/x: alias names must be/,
    ],
    [
      "uppercase alias",
      good.replace("fast: groq/m1", "Fast: groq/m1"),
      /aliases\.Fast: alias names must be/,
    ],
  ];
  it.each(cases)("%s", (_name, text, message) => {
    expect(() => parseConfig(text, "test.yaml")).toThrow(ConfigError);
    expect(() => parseConfig(text, "test.yaml")).toThrow(message);
    expect(() => parseConfig(text, "test.yaml")).toThrow(/^test\.yaml: /);
  });

  it("names the file when it cannot be read", async () => {
    await expect(loadConfig("no/such/models.yaml")).rejects.toThrow(
      /no\/such\/models\.yaml: cannot read file \(ENOENT\)/,
    );
  });
});

describe("server startup", () => {
  it("exits 1 with one clear line when the config is invalid, before listening", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-config-"));
    const bad = join(dir, "models.yaml");
    writeFileSync(bad, "version: 1\nproviders: {}\nmodels:\n  - { provider: openai, model: x }\n");

    const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        ["--import", "tsx", "src/index.ts"],
        { env: { ...process.env, MODELS_CONFIG: bad, PORT: "0" }, timeout: 30_000 },
        (err, _stdout, stderr) => {
          resolve({ code: err ? (typeof err.code === "number" ? err.code : null) : 0, stderr });
        },
      );
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("invalid model config:");
    expect(result.stderr).toContain('models[0].provider: unknown provider "openai"');
  }, 40_000);

  it("exits 1 with a clear line when Postgres is unreachable, without printing the password", async () => {
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        ["--import", "tsx", "src/index.ts"],
        {
          env: {
            ...process.env,
            MODELS_CONFIG: CONFIG_PATH,
            DATABASE_URL: "postgres://gateway:SuperSecretPw9@127.0.0.1:1/gateway",
            PORT: "0",
          },
          timeout: 30_000,
        },
        (err, _stdout, stderr) => {
          resolve({ code: err ? (typeof err.code === "number" ? err.code : null) : 0, stderr });
        },
      );
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("database not ready: cannot reach Postgres at 127.0.0.1:1");
    expect(result.stderr).not.toContain("SuperSecretPw9");
  }, 40_000);
});
