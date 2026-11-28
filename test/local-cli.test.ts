// The runtime end-to-end checks cover run/status/report/stop. Invalid input must
// fail before Codex or any model is started, including local inference setup.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";

test("local command help and invalid inputs need no accounts or model calls", async () => {
  for (const args of [
    ["--help"],
    ["run"],
    ["run", "https://example.com", "--methods", "INVALID"],
    ["run", "https://example.com", "--local-provider", "unknown"],
    ["run", "https://example.com", "--local-provider", "ollama"],
  ]) {
    const child = spawn(process.execPath, ["scripts/lux.ts", ...args], {
      env: { ...process.env, OPENAI_API_KEY: "", CODEX_API_KEY: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (data) => (output += data));
    child.stderr.on("data", (data) => (output += data));
    assert.equal(
      (await once(child, "exit"))[0],
      args[0] === "--help" ? 0 : 1,
      output,
    );
    if (args[0] === "--help") assert.match(output, /local-provider/);
  }
});
