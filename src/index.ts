import type { FastifyBaseLogger } from "fastify";
import { CachedKeyStore } from "./auth/cached-key-store.js";
import { PgKeyStore } from "./auth/key-store.js";
import { ConfigError, loadConfig } from "./config/models.js";
import { loadPrices } from "./config/prices.js";
import { checkDatabase, createPool, DatabaseSetupError } from "./db.js";
import { LogWriter, PgLogSink } from "./logging/log-writer.js";
import { GeminiAdapter } from "./providers/gemini.js";
import { GroqAdapter } from "./providers/groq.js";
import { OllamaAdapter } from "./providers/ollama.js";
import { buildServer } from "./server.js";

// Process entry point: `npm run dev` (tsx) or `npm start` (compiled dist/).
// Binds to 127.0.0.1 by default so the gateway is not exposed on the LAN by accident.
const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "127.0.0.1";
const configPath = process.env.MODELS_CONFIG ?? "config/models.yaml";
const pricesPath = process.env.PRICES_CONFIG ?? "config/prices.yaml";

/** Startup problems we can explain in one line: print it and exit 1, before listening. */
function fatal(message: string): never {
  console.error(message);
  process.exit(1);
}

// 1. Model config and price table (fail fast on any mistake; every model must have a price).
let config;
let prices;
try {
  config = await loadConfig(configPath);
  prices = await loadPrices(pricesPath, config.models);
} catch (err) {
  if (err instanceof ConfigError) fatal(`invalid model config: ${err.message}`);
  throw err;
}

// The server's logger, bound once the server exists (callbacks below fire only after that).
const late: { log?: FastifyBaseLogger } = {};

// 2. Postgres: reachable and migrated, because every /v1 request checks a client key there.
const dbUrl = process.env.DATABASE_URL;
let pool;
try {
  pool = createPool(dbUrl, {
    onIdleError: (err) => late.log?.warn({ err }, "idle Postgres connection lost"),
  });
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

// 4. Request logging and key checks, both resilient to a Postgres outage:
//    - log rows are written in the background; failures are counted (GET /health), never thrown;
//    - keys are cached 60 s, and served up to 1 h old if Postgres is unreachable (decision D31).
const writer = new LogWriter(new PgLogSink(pool), {
  onError: (err) => late.log?.warn({ err }, "request log write failed"),
});
const keyStore = new CachedKeyStore(new PgKeyStore(pool), {
  freshMs: 60_000,
  staleIfErrorMs: 60 * 60_000,
  onStaleServed: (err) => late.log?.warn({ err }, "key store unreachable: using cached key"),
});

const app = buildServer({
  config,
  adapters,
  keyStore,
  // Logs go to stdout with provider keys and anything key-shaped scrubbed from every line.
  logging: { destination: process.stdout, secrets: providerKeys },
  requestLog: { writer, prices },
});
late.log = app.log;
app.addHook("onClose", async () => {
  // Give queued log rows a bounded chance to land before the pool closes.
  await Promise.race([writer.flush(), new Promise((r) => setTimeout(r, 5_000))]);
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
