import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // Tests never call real providers or need a database. Live smoke tests (tests/live/) run
    // via `npm run test:live`; Postgres tests (tests/db/) via `npm run test:db`.
    exclude: ["tests/live/**", "tests/db/**", "node_modules/**"],
  },
});
