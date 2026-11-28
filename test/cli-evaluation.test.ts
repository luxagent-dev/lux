import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cliEvaluationFiles } from "./cli-evaluation-fixture.ts";
test("count-customers fixture exposes the lost row and its corrected control", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-cli-eval-"));
  const cases = [];
  try {
    for (const fixed of [false, true]) {
      const files = await cliEvaluationFiles(fixed);
      for (const file of files)
        await writeFile(join(directory, basename(file.path)), file.bytes);
      const args = [
        join(directory, "count-customers.cjs"),
        join(directory, "customers.csv"),
      ];
      const result = await promisify(execFile)(process.execPath, args, {
        timeout: 5000,
      });
      assert.equal(result.stdout.trim(), fixed ? "2" : "1");
      cases.push({
        fixed,
        command: ["node", ...args],
        expectedCustomerCount: 2,
        actual: Number(result.stdout.trim()),
        exitCode: 0,
      });
    }
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/cli-fixture.json",
      JSON.stringify({ input: "name\nAlice\nBob\n", cases }, null, 2),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
