// Failures: the runtime bypasses method rules through shell networking; imported
// user tools escape scope; invalid final data is published; browser evidence is lost;
// another process keeps the run's database busy and the whole run crashes.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  chmod,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";

for (const scenario of ["empty", "finding", "stop", "busy"])
  test(`standard local runtime handles ${scenario} through the enforced MCP boundary`, async () => {
    const finding = scenario === "finding";
    const root = await mkdtemp(join(tmpdir(), "lux-codex-"));
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.method!);
      res.setHeader("content-type", "text/html");
      res.end(
        "<p>Hello</p><script>fetch('/write', {method:'POST'}).catch(()=>{});</script>",
      );
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const bin = join(root, "bin");
      await mkdir(bin);
      const executable = join(bin, "codex");
      await writeFile(
        executable,
        `#!/bin/sh\nexec '${process.execPath}' '${resolve("test/codex-cli-fixture.mjs")}' "$@"\n`,
      );
      await chmod(executable, 0o700);
      const child = spawn(
        process.execPath,
        [
          "scripts/lux.ts",
          "run",
          `http://127.0.0.1:${(server.address() as { port: number }).port}`,
          "--allow-local",
          "--methods",
          "GET,HEAD",
          "--output",
          join(root, "run"),
        ],
        {
          env: {
            ...process.env,
            PATH: bin + ":" + process.env.PATH,
            LUX_FIXTURE_SERVER: resolve("src/native-browser-server.ts"),
            LUX_FIXTURE_RECEIPT: join(root, "receipt.json"),
            LUX_FIXTURE_FINDING: finding ? "1" : "0",
            LUX_FIXTURE_WAIT: scenario === "stop" ? "1" : "0",
            LUX_FIXTURE_LOCK_MS: scenario === "busy" ? "7000" : "",
            LUX_QA_GITHUB_TOKEN: "offline-publisher",
            OPENAI_API_KEY: "",
            LUX_HOSTED_ANTHROPIC_API_KEY: "",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let output = "";
      child.stdout.on("data", (data) => (output += data));
      child.stderr.on("data", (data) => (output += data));
      const exited = once(child, "exit");
      if (scenario === "stop") {
        let ready = false;
        for (
          let attempt = 0;
          attempt < 500 && !ready && child.exitCode === null;
          attempt++
        ) {
          ready = !!(await readFile(join(root, "receipt.json"), "utf8").catch(
            () => "",
          ));
          if (!ready) await new Promise((done) => setTimeout(done, 20));
        }
        const detail = await readFile(
          join(root, "run", "report.json"),
          "utf8",
        ).catch(() => "");
        assert(ready, output + (detail ? JSON.parse(detail).run?.error : ""));
        const stop = spawn(
          process.execPath,
          ["scripts/lux.ts", "stop", join(root, "run")],
          { stdio: "ignore" },
        );
        assert.equal((await once(stop, "exit"))[0], 0);
      }
      const exit = (await exited)[0];
      const failureReport = await readFile(
        join(root, "run", "report.json"),
        "utf8",
      ).catch(() => "");
      assert.equal(
        exit,
        scenario === "stop" ? 130 : 0,
        output + (failureReport ? JSON.parse(failureReport).run?.error : ""),
      );
      assert.deepEqual(
        requests,
        finding ? ["GET", "GET", "GET"] : ["GET", "GET"],
      );
      const report = JSON.parse(
        await readFile(join(root, "run", "report.json"), "utf8"),
      );
      assert.equal(
        report.run.state,
        scenario === "stop" ? "stopped" : "completed",
      );
      assert.equal(report.findings.length, finding ? 1 : 0);
      if (finding) assert(report.findings[0].evidenceIds.length >= 3);
      assert(
        report.evidence.some(
          (e: { observation: { status?: number } }) =>
            e.observation.status === 200,
        ),
      );
      for (const command of ["status", "report"]) {
        const inspect = spawn(
          process.execPath,
          ["scripts/lux.ts", command, join(root, "run")],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let text = "";
        inspect.stdout.on("data", (data) => (text += data));
        assert.equal((await once(inspect, "exit"))[0], 0);
        const saved = JSON.parse(text);
        assert.equal(
          command === "report" ? saved.run.id : saved.id,
          report.run.id,
        );
      }
      await mkdir("test-results", { recursive: true });
      await writeFile(
        `test-results/codex-local-${scenario}.json`,
        JSON.stringify(
          {
            command: "node --test test/codex-local.test.ts",
            requests,
            report,
            transport: JSON.parse(
              await readFile(join(root, "receipt.json"), "utf8"),
            ),
          },
          null,
          2,
        ),
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  });
