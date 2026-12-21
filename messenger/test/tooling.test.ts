import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

// Guards the lint configuration itself: invariant I1 depends on it.
const eslint = new ESLint({ cwd: new URL("..", import.meta.url).pathname });

async function severity(file: string, rule: string): Promise<unknown> {
  const config = (await eslint.calculateConfigForFile(file)) as { rules: Record<string, unknown[] | undefined> };
  return config.rules[rule]?.[0];
}

describe("lint configuration", () => {
  it.each(["packages/relay/src/app.ts", "packages/protocol/src/identity.ts"])("forbids console in %s", async (file) => {
    expect(await severity(file, "no-console")).toBe(2);
  });

  it("requires promises to be awaited or handled", async () => {
    expect(await severity("packages/protocol/src/mls.ts", "@typescript-eslint/no-floating-promises")).toBe(2);
  });
});
