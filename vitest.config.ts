import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // The render check (headless Chromium) has its own test; elsewhere it would only slow races down.
    env: { LLM_PROVIDER: "faux", DATA_DIR: "data-test", RENDER_CHECK: "off" },
    testTimeout: 20_000,
  },
});
