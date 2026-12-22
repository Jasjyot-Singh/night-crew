import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "lcov"],
      include: ["src/**"],
      // The page is not a module; test helpers live in test/, outside `include`.
      exclude: ["src/dashboard/page.html"],
    },
  },
});
