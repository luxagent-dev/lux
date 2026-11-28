// Failures: valid CI roles are rejected, unknown/prototype names reach service
// setup, or a partial suite is silently treated as the complete local gate.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

test("the local command accepts explicit CI roles and rejects unknown names before infrastructure", () => {
  for (const mode of [
    "test",
    "test-core",
    "test-runtime",
    "test-unit",
    "test-browser",
    "constructor",
    "__proto__",
    "unknown",
  ]) {
    assert.throws(
      () =>
        execFileSync(process.execPath, ["scripts/local.ts", mode], {
          env: { ...process.env, VERCEL: "1" },
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 10000,
        }),
      (error) => {
        const message = String((error as { stderr: Buffer }).stderr);
        assert.match(
          message,
          mode.startsWith("test")
            ? /Local services cannot run on Vercel/
            : /Unknown local command/,
        );
        return true;
      },
    );
  }
});
