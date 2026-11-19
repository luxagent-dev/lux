import type { Page } from "playwright";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Resolve the locked local package; browser checks never install their tools.
const require = createRequire(import.meta.url);
const checker = await import(require.resolve("lintapple"));
export const checkPage: (
  page: Page,
  policy: unknown,
) => Promise<{ findings: any[]; [key: string]: unknown }> = checker.checkPage;
export const { expectUI } = await import(
  require.resolve("lintapple/playwright")
);

export function profileUi(output: string) {
  const samples: { operation: string; elapsedMs: number; passed: boolean }[] =
    [];
  process.once("exit", () => {
    mkdirSync(output, { recursive: true });
    writeFileSync(
      join(output, "timings.json"),
      JSON.stringify({ samples }, null, 2) + "\n",
    );
  });
  return async <T>(operation: string, run: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    let passed = false;
    try {
      const result = await run();
      passed = true;
      return result;
    } finally {
      samples.push({ operation, elapsedMs: performance.now() - start, passed });
    }
  };
}
