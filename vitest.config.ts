import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/globalSetup.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    env: {
      NODE_ENV: "test",
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/tomato_test",
      REDIS_PREFIX: "tomato_test",
      EVAL_HOOKS_ENABLED: "true",
      RATE_LIMIT_ENABLED: "false",
      AI_ENABLED: "false",
      LOG_LEVEL: "warn",
      PAYMENT_WEBHOOK_SECRET: "whsec_aiopen_r2_test",
    },
  },
});
