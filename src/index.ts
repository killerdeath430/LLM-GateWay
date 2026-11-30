import { PgKeyStore } from "./auth/key-store.js";
import { ConfigError, loadConfig } from "./config/models.js";
import { checkDatabase, createPool, DatabaseSetupError } from "./db.js";
import { GeminiAdapter } from "./providers/gemini.js";
import { GroqAdapter } from "./providers/groq.js";
import { OllamaAdapter } from "./providers/ollama.js";
import { buildServer } from "./server.js";

// Process entry point: `npm run dev` (tsx) or `npm start` (compiled dist/).
// Binds to 127.0.0.1 by default so the gateway is not exposed on the LAN by accident.
const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "127.0.0.1";
const configPath = process.env.MODELS_CONFIG ?? "config/models.yaml";

/** Startup problems we can explain in one line: print it and exit 1, before listening. */
function fatal(message: string): never {
  console.error(message);
  process.exit(1);
}

// 1. Model config (fail fast on any mistake).
let config;
try {
  config = await loadConfig(configPath);
} catch (err) {
  if (err instanceof ConfigError) fatal(`invalid model config: ${err.message}`);
  throw err;
}

// 2. Postgres: reachable and migrated, because every /v1 request checks a client key there.
const dbUrl = process.env.DATABASE_URL;
let pool;
try {
  pool = createPool(dbUrl);
  await checkDatabase(pool, dbUrl);
} catch (err) {
  if (err instanceof DatabaseSetupError) {
    await pool?.end();
    fatal(`database not ready: ${err.message}`);
  }
  throw err;
}

// 3. Provider adapters. Keys come only from the environment (.env locally). A missing key
// doesn't stop startup, so other providers keep working; calls to that provider get a 502.
const providerKeys = [process.env.GROQ_API_KEY, process.env.GEMINI_API_KEY];
const adapters = {
  groq: new GroqAdapter({ apiKey: process.env.GROQ_API_KEY }),
  gemini: new GeminiAdapter({ apiKey: process.env.GEMINI_API_KEY }),
  ollama: new OllamaAdapter(
    process.env.OLLAMA_BASE_URL ? { baseUrl: process.env.OLLAMA_BASE_URL } : {},
  ),
};

const app = buildServer({
  config,
  adapters,
  keyStore: new PgKeyStore(pool),
  // Logs go to stdout with provider keys and anything key-shaped scrubbed from every line.
  logging: { destination: process.stdout, secrets: providerKeys },
});
app.addHook("onClose", async () => {
  await pool.end();
});

for (const [name, key] of [
  ["GROQ_API_KEY", process.env.GROQ_API_KEY],
  ["GEMINI_API_KEY", process.env.GEMINI_API_KEY],
] as const) {
  if (!key) app.log.warn(`${name} is not set: requests to that provider will fail with 502`);
}

// Ctrl+C / docker stop: finish in-flight requests, close the pool, exit.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void app.close().then(() => process.exit(0));
  });
}

try {
  await app.listen({ port, host });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
