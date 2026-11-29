import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // Tests never call real providers. Live smoke tests live in tests/live/ and run only via
    // `npm run test:live` (vitest.live.config.ts).
    exclude: ["tests/live/**", "node_modules/**"],
  },
});
