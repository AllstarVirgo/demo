import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    env: { LLM_PROVIDER: "faux", DATA_DIR: "data-test" },
    testTimeout: 20_000,
  },
});
