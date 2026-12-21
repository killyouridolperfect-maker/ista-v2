import { defineConfig } from "vitest/config";

// `npm test` at the root runs every package plus the tooling checks in test/.
export default defineConfig({
  test: {
    projects: ["packages/*", { test: { name: "tooling", include: ["test/**/*.test.ts"] } }],
  },
});
