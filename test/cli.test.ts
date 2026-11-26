// Exercise the executable against HTTP, including token scope, idempotency,
// non-success exits, and an uncertain write that must never be retried.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

test("CLI controls use the public API and never retry an uncertain write", async () => {
  const calls: { method: string; path: string; key?: string; body: unknown }[] =
    [];
  const server = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, "Bearer lux_test_cli");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    calls.push({
      method: request.method!,
      path: request.url!,
      key: request.headers["idempotency-key"] as string,
      body: body ? JSON.parse(body) : null,
    });
    if (request.url === "/api/v1/lost") return response.destroy();
    response.setHeader("content-type", "application/json");
    response.writeHead(request.url === "/api/v1/denied" ? 403 : 200);
    response.end(
      JSON.stringify(
        request.url === "/api/v1/denied"
          ? { error: "Access denied" }
          : { state: "running" },
      ),
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert(address && typeof address !== "string");
  const execute = (args: string[], env = {}) =>
    promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL("../scripts/lux.mjs", import.meta.url)), ...args],
      {
        env: {
          ...process.env,
          LUX_URL: `http://127.0.0.1:${address.port}`,
          LUX_API_TOKEN: "lux_test_cli",
          ...env,
        },
        timeout: 10000,
      },
    );
  try {
    const id =
      "a".repeat(8) +
      "-" +
      "b".repeat(4) +
      "-" +
      "c".repeat(4) +
      "-" +
      "d".repeat(4) +
      "-" +
      "e".repeat(12);
    assert.equal(
      JSON.parse((await execute(["run", id])).stdout).state,
      "running",
    );
    assert.equal(calls.at(-1)!.path, `/api/v1/agents/${id}/runs`);
    assert.match(calls.at(-1)!.key!, /^[a-f0-9-]{36}$/);
    await execute(["feed"]);
    assert.equal(calls.at(-1)!.path, "/api/v1/findings/search");
    assert.deepEqual(calls.at(-1)!.body, { actionableOnly: true });
    await execute([
      "PUT",
      `/agents/${id}`,
      "--data",
      JSON.stringify({
        projectId: id,
        model: "gpt-6-luna",
        execution: "local_worker",
      }),
    ]);
    assert.equal(calls.at(-1)!.path, `/api/v1/agents/${id}`);
    assert.deepEqual(calls.at(-1)!.body, {
      projectId: id,
      model: "gpt-6-luna",
      execution: "local_worker",
    });
    await execute(["pause", id]);
    assert.deepEqual(calls.at(-1)!.body, { command: "pause" });
    await execute(["message", id, "Focus on checkout."]);
    assert.deepEqual(calls.at(-1)!.body, {
      command: "message",
      message: "Focus on checkout.",
    });
    await execute([
      "POST",
      "/setup",
      "--data",
      '{"project":{"origin":"https://example.com"}}',
      "--idempotency-key",
      "reuse_this_key_123",
    ]);
    assert.equal(calls.at(-1)!.key, "reuse_this_key_123");
    await assert.rejects(execute(["GET", "/denied"]), (error: unknown) =>
      /403.*Access denied/.test((error as { stderr: string }).stderr),
    );
    const before = calls.length;
    await assert.rejects(
      execute(["POST", "/lost", "--idempotency-key", "uncertain_write_123"]),
      (error: unknown) =>
        /uncertain_write_123/.test((error as { stderr: string }).stderr),
    );
    assert.equal(calls.length, before + 1);
    for (const path of [
      "//example.com",
      "/../outside",
      "/%2e%2e/outside",
      "/\\example.com",
    ])
      await assert.rejects(execute(["GET", path]));
    assert.equal(calls.length, before + 1);
    await assert.rejects(execute(["agents"], { LUX_API_TOKEN: "" }));
    assert.equal(calls.length, before + 1);
    assert((await execute(["help"])).stdout.includes("stop"));
    await mkdir("test-results/cli", { recursive: true });
    await writeFile(
      "test-results/cli/receipt.json",
      JSON.stringify({ passed: true, calls, paidCalls: 0 }, null, 2),
    );
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
});
