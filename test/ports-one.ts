import { startProductionApp } from "./production-app.ts";
import { writeFile, access } from "node:fs/promises";
import assert from "node:assert/strict";
const app = await startProductionApp();
try {
  console.log("PORT READY", process.argv[1], app.origin);
  await writeFile("test-results/ports-one", app.origin);
  const deadline = Date.now() + 5000;
  while (true) {
    try {
      await access("test-results/ports-two");
      break;
    } catch (err) {
      if (Date.now() > deadline) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.notEqual(
    app.origin,
    await (
      await import("node:fs/promises")
    ).readFile("test-results/ports-two", "utf8"),
  );
  assert((await fetch(app.origin + "/demo")).ok);
} finally {
  app.close();
}
