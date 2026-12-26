import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
// This invokes the installed runtime sandbox only; it performs no model request.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile, mkdtemp, readFile, rm } from "node:fs/promises";
const cli = process.env.LUX_SANDBOX_CLI || "codex";
const available =
  spawnSync(cli, ["--version"], {
    env: { NODE_ENV: "test", PATH: process.env.PATH },
  }).status === 0;
test(
  "the installed Codex sandbox blocks direct shell networking",
  { skip: !available },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lux-boundary-"));
    const workspace = join(root, "work");
    await mkdir(workspace);

    const ledger = join(root, "ledger");
    await writeFile(ledger, "owner");
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.end("reachable");
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    // On Linux the CLI refuses to create its helpers under /tmp.
    const home = await mkdtemp(
      join(process.env.RUNNER_TEMP || homedir(), ".lux-sandbox-"),
    );
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      assert.equal(await (await fetch(url)).text(), "reachable");
      requests = 0;
      // On Linux, console.log can lose the sandbox child's piped output.
      const code = `
        const fs = require("node:fs");
        const report = (line) => fs.writeSync(1, line + "\\n");
        report("sandbox child started");
        try {
          fs.writeFileSync(${JSON.stringify(ledger)}, "changed");
          process.exit(8);
        } catch (error) {
          report("write denied " + error.code);
        }
        fetch(${JSON.stringify(url)}, { method: "POST" }).then(
          () => process.exit(9),
          (error) => report("network refused " + String(error)),
        );
      `;
      const child = spawn(
        cli,
        [
          "sandbox",
          "-c",
          "sandbox_workspace_write.exclude_slash_tmp=true",
          "-c",
          "sandbox_workspace_write.exclude_tmpdir_env_var=true",
          "-c",
          'sandbox_mode="workspace-write"',
          "-c",
          "sandbox_workspace_write.network_access=false",
          "--",
          process.execPath,
          "-e",
          code,
        ],
        {
          cwd: workspace,
          env: {
            NODE_ENV: "test",
            HOME: home,
            CODEX_HOME: home,
            PATH: process.env.PATH,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let output = "";
      child.stdout.on("data", (data) => (output += data));
      child.stderr.on("data", (data) => (output += data));
      const [status] = await once(child, "close");
      assert.match(
        output,
        /^sandbox child started$/m,
        `The sandbox did not start.
${output}`,
      );
      assert.equal(status, 0, output);
      assert.equal(requests, 0, output);
      assert.equal(await readFile(ledger, "utf8"), "owner");
      assert.match(output, /^write denied /m);
      assert.match(output, /^network refused .*fetch failed/m);
      assert.match(output, /fetch|permission|denied|permitted|network/i);
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/codex-sandbox.json",
        JSON.stringify(
          {
            command: "node --test test/codex-sandbox.test.ts",
            requests,
            output,
          },
          null,
          2,
        ),
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await rm(home, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  },
);
