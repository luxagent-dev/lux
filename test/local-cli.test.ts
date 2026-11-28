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

// An opaque CLI/MCP implementation can issue requests outside the HTTP adapter.
// Reject that combination before starting the standard runtime or creating a run.
test("locked local runs reject opaque tools before starting Codex", async () => {
  const { mkdtemp, mkdir, writeFile, chmod, access, rm } =
    await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(join(tmpdir(), "lux-policy-"));
  try {
    const bin = join(root, "bin");
    await mkdir(bin);
    const marker = join(root, "started");
    await writeFile(
      join(bin, "codex"),
      `#!/bin/sh\nprintf started > '${marker}'\nexit 99\n`,
    );
    await chmod(join(bin, "codex"), 0o700);
    const results: unknown[] = [];
    for (const opaque of ["cli", "mcp"]) {
      const config = join(root, `${opaque}.json`);
      const software = {
        packages: [{ name: "http-client", version: "1.0.0" }],
        commands: [
          {
            program: "http-client",
            prefix: ["request"],
            purpose: "Call an API",
          },
        ],
        setup: [],
        credentials: [],
      };
      await writeFile(
        config,
        JSON.stringify({
          project:
            opaque === "mcp"
              ? {
                  mcps: [
                    {
                      name: "proxy",
                      url: "https://proxy.example.test/mcp",
                      credentialEnv: "",
                      tools: ["request"],
                    },
                  ],
                }
              : {},
          agent:
            opaque === "cli" ? { software } : { mcpTools: ["proxy/request"] },
        }),
      );
      const output = join(root, opaque);
      const child = spawn(
        process.execPath,
        [
          "scripts/lux.ts",
          "run",
          "https://example.com",
          "--methods",
          "GET,HEAD",
          "--config",
          config,
          "--output",
          output,
        ],
        {
          env: {
            ...process.env,
            PATH: bin + ":" + process.env.PATH,
            OPENAI_API_KEY: "",
            CODEX_API_KEY: "",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let text = "";
      child.stdout.on("data", (data) => (text += data));
      child.stderr.on("data", (data) => (text += data));
      assert.equal((await once(child, "exit"))[0], 1, text);
      assert.match(text, /cannot.*CLI.*MCP/i);
      await assert.rejects(access(marker));
      await assert.rejects(access(output));
      results.push({
        opaque,
        exitCode: 1,
        runtimeStarted: false,
        outputCreated: false,
        message: text.trim(),
      });
    }
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/local-policy-boundary.json",
      JSON.stringify(
        { command: "node --test test/local-cli.test.ts", results },
        null,
        2,
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
