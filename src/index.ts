import { ConfigError, loadConfig } from "./config/models.js";
import { GeminiAdapter } from "./providers/gemini.js";
import { GroqAdapter } from "./providers/groq.js";
import { OllamaAdapter } from "./providers/ollama.js";
import { buildServer } from "./server.js";

// Process entry point: `npm run dev` (tsx) or `npm start` (compiled dist/).
// Binds to 127.0.0.1 by default so the gateway is not exposed on the LAN by accident.
const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "127.0.0.1";
const configPath = process.env.MODELS_CONFIG ?? "config/models.yaml";

// Fail fast: a bad model config stops startup with one clear line, before anything listens.
let config;
try {
  config = await loadConfig(configPath);
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(`invalid model config: ${err.message}`);
    process.exit(1);
  }
  throw err;
}

// Provider keys come only from the environment (.env locally). A missing key doesn't stop
// startup, so the other providers keep working; calls to that provider get a 502 auth_error.
const adapters = {
  groq: new GroqAdapter({ apiKey: process.env.GROQ_API_KEY }),
  gemini: new GeminiAdapter({ apiKey: process.env.GEMINI_API_KEY }),
  ollama: new OllamaAdapter(
    process.env.OLLAMA_BASE_URL ? { baseUrl: process.env.OLLAMA_BASE_URL } : {},
  ),
};

const app = buildServer({ config, adapters, logger: true });
for (const [name, key] of [
  ["GROQ_API_KEY", process.env.GROQ_API_KEY],
  ["GEMINI_API_KEY", process.env.GEMINI_API_KEY],
] as const) {
  if (!key) app.log.warn(`${name} is not set: requests to that provider will fail with 502`);
}

try {
  await app.listen({ port, host });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
