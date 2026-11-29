/**
 * Live smoke tests: real provider calls, run only on purpose via `npm run test:live`.
 * `npm test` uses vitest.config.ts, which excludes tests/live/, so it never calls a provider.
 *
 * Loads .env (if present) so the adapters get their keys; tests skip a provider whose key is
 * missing. Runs files one at a time and tests in order, to stay gentle on free-tier limits.
 */
import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

if (existsSync(".env")) process.loadEnvFile(".env");

export default defineConfig({
  test: {
    include: ["tests/live/**/*.live.test.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 120_000,
  },
});
