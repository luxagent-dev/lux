// Failures: setup contacts hosted services, scope allows POST, missing report,
// secrets in exports, invalid configuration starts a session, live run is lost.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("local terminal testing saves evidence without accounts or a web server", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-cli-"));
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.method!);
    res.end("Hello");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const child = spawn(
      process.execPath,
      [
        "test/local-cli-fixture.ts",
        "run",
        url,
        "--output",
        root,
        "--allow-local",
        "--methods",
        "GET,HEAD",
        "--max-minutes",
        "1",
      ],
      {
        env: {
          ...process.env,
          OPENAI_API_KEY: "",
          CLERK_SECRET_KEY: "",
          LUX_BILLING_MODE: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout.on("data", (data) => (output += data));
    child.stderr.on("data", (data) => (output += data));
    const [code] = await once(child, "exit");
    assert.equal(code, 0, output);
    assert.deepEqual(requests, ["GET"]);
    const report = JSON.parse(
      await readFile(join(root, "report.json"), "utf8"),
    );
    assert.equal(report.run.state, "completed");
    assert.equal(report.findings.length, 0);
    assert(
      report.evidence.some(
        (e: { observation: { status?: number } }) =>
          e.observation.status === 200,
      ),
    );
    assert(
      report.events.some((e: { message: string }) =>
        e.message.includes("POST was blocked"),
      ),
    );
    const status = spawn(process.execPath, ["scripts/lux.ts", "status", root], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let statusText = "";
    status.stdout.on("data", (data) => (statusText += data));
    assert.equal((await once(status, "exit"))[0], 0);
    assert.equal(JSON.parse(statusText).state, "completed");
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/local-cli.json",
      JSON.stringify(
        { command: "node --test test/local-cli.test.ts", requests, report },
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

test("another terminal stops a local run and its session is released", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-cli-stop-"));
  const child = spawn(
    process.execPath,
    [
      "test/local-cli-fixture.ts",
      "run",
      "https://example.com",
      "--output",
      root,
    ],
    {
      env: { ...process.env, LUX_CLI_SCENARIO: "wait", LUX_BILLING_MODE: "" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  child.stderr.on("data", (data) => (output += data));
  const exit = once(child, "exit");
  try {
    for (let i = 0; i < 100 && !output.includes("runId"); i++)
      await new Promise((done) => setTimeout(done, 20));
    assert(output.includes("runId"), output);
    const stop = spawn(process.execPath, ["scripts/lux.ts", "stop", root], {
      stdio: "ignore",
    });
    assert.equal((await once(stop, "exit"))[0], 0);
    assert.equal((await exit)[0], 130, output);
    const report = JSON.parse(
      await readFile(join(root, "report.json"), "utf8"),
    );
    assert.equal(report.run.state, "stopped");
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await rm(root, { recursive: true, force: true });
  }
});
