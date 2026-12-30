// Shared command failures: quoted names consume flags; launch/run key choices
// disappear in transport; defaults require JSON; chat asks for secret values.
import test from "node:test";
import assert from "node:assert/strict";
import { resolveAdvancedCommand } from "../src/advanced-command.ts";
import { discordSlashCommand } from "../src/discord-slash.ts";
const id = "11111111-1111-4111-8111-111111111111";
test("named key aliases reach the shared API from friendly commands", async () => {
  const resolve = (text: string) =>
    resolveAdvancedCommand(text, async () => [{ id, name: "Checkout tests" }]);
  assert.deepEqual(await resolve('run "Checkout tests" --key acme'), {
    method: "POST",
    path: `/agents/${id}/runs`,
    body: { providerKeyId: "acme" },
  });
  assert.deepEqual(await resolve(`run ${id} --key personal`), {
    method: "POST",
    path: `/agents/${id}/runs`,
    body: { providerKeyId: "personal" },
  });
  assert.deepEqual(await resolve('key "Checkout tests" acme'), {
    method: "PATCH",
    path: `/agents/${id}`,
    body: { providerKeyId: "acme" },
  });
  assert.deepEqual(await resolve('key "Checkout tests" reset'), {
    method: "PATCH",
    path: `/agents/${id}`,
    body: { providerKeyId: null },
  });
  assert.deepEqual(await resolve("keys"), {
    method: "GET",
    path: "/account/provider-keys",
  });
  assert.deepEqual(await resolve("default-key anthropic acme"), {
    method: "PUT",
    path: "/account/provider-key-default",
    body: { provider: "anthropic", id: "acme" },
  });
  const launch = await resolve(
    "launch https://example.com --model claude-sonnet-5-5 --key acme",
  );
  assert(launch);
  assert.equal((launch.body as any).agent.providerKeyId, "acme");
  assert.equal((launch.body as any).agent.model, "claude-sonnet-5-5");
  await assert.rejects(
    () => resolve(`run ${id} --key acme --key personal`),
    /once|Use/,
  );
  assert.equal(
    discordSlashCommand({
      getSubcommand: () => "run",
      getString: (name: string) =>
        ({ agent: "Checkout tests", key: "acme" })[name] || null,
      getInteger: () => null,
    } as any),
    'run "Checkout tests" --key "acme"',
  );
});

test("both executable CLI entries send named-key selections", async () => {
  const { createServer } = await import("node:http"),
    { execFile } = await import("node:child_process"),
    { promisify } = await import("node:util"),
    { mkdir, writeFile } = await import("node:fs/promises");
  const calls: any[] = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer lux_synthetic");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    const body = text ? JSON.parse(text) : undefined;
    const path = req.url!.replace("/api/v1", "");
    calls.push({ path, method: req.method, body });
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify(
        path === "/history/search"
          ? { items: [{ id, name: "Checkout tests" }] }
          : path === "/account/provider-keys"
            ? { keys: [] }
            : { ok: true },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  try {
    const command =
      (script: string) =>
      (...args: string[]) =>
        promisify(execFile)(process.execPath, [script, ...args], {
          env: {
            ...process.env,
            LUX_API_TOKEN: "lux_synthetic",
            LUX_URL: `http://127.0.0.1:${address.port}`,
          },
          timeout: 15000,
        });
    // The package's command hands every command over. The other one first decides
    // which commands stay on this computer, so each command is tried there.
    for (const script of ["scripts/lux.mjs", "scripts/lux.ts"]) {
      await command(script)("keys");
      assert.equal(calls.at(-1).path, "/account/provider-keys");
      calls.length = 0;
    }
    const run = command("scripts/lux.ts");
    await run("default-key", "anthropic", "acme");
    assert.deepEqual(calls.at(-1).body, {
      provider: "anthropic",
      id: "acme",
    });
    await run("key", "Checkout tests", "personal");
    assert.deepEqual(calls.at(-1).body, { providerKeyId: "personal" });
    await run("run", "Checkout tests", "--key", "acme");
    assert.deepEqual(calls.at(-1).body, { providerKeyId: "acme" });
    await run(
      "launch",
      "https://example.com",
      "--model",
      "claude-sonnet-5-5",
      "--key",
      "acme",
    );
    assert.equal(calls.at(-1).body.agent.providerKeyId, "acme");
    await mkdir("test-results/named-key-commands", { recursive: true });
    await writeFile(
      "test-results/named-key-commands/receipt.json",
      JSON.stringify(
        {
          passed: true,
          syntheticHTTP: true,
          entries: ["scripts/lux.mjs", "scripts/lux.ts"],
          calls,
        },
        null,
        2,
      ),
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
