import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/__tests__/perf/**/*.perf.test.ts"],
    exclude: ["dist/**", "node_modules/**", ".claude/**"],
    testTimeout: 60000,
    hookTimeout: 30000,
    reporters: ["verbose"],
    // Single thread — IMAP connections are sequential per account
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
  },
});
