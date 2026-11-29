import { ConfigError, loadConfig } from "./config/models.js";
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

const app = buildServer({ config, logger: true });

try {
  await app.listen({ port, host });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
