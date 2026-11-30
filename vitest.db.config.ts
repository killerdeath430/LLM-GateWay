/**
 * Database tests against the local Postgres (docker compose up -d && npm run migrate).
 * Run with `npm run test:db`. `npm test` (vitest.config.ts) excludes tests/db/, so it needs no
 * database. Loads .env for DATABASE_URL.
 */
import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

if (existsSync(".env")) process.loadEnvFile(".env");

export default defineConfig({
  test: {
    include: ["tests/db/**/*.db.test.ts"],
    environment: "node",
    fileParallelism: false,
  },
});
