// Failures: broken stdio packaging; no real navigation; lost form input; missing
// evidence; credentials in output; stale/forged tokens;
// cross-run access; paused/stopped actions; repeated writes after cancellation;
// startup consuming the execution window; unfinished cleanup reported complete;
// a check, page load or click reads the run although reserving the action checks
// it; a wait uses the deadline the run had when the browser started.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { Pool } from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { workerAPI } from "../src/worker-api.ts";
import { failure } from "../src/hosted-api.ts";
import { agentSchema, projectSchema, MODEL, redact } from "../src/domain.ts";
import { nativeBrowserToken } from "../src/native-browser-access.ts";
import { nativeBrowserSetupCommand } from "../src/native-browser-runtime.ts";

const configured = Boolean(process.env.LUX_TEST_DATABASE_URL);
test(
  "a hosted agent uses a real headless browser through run-bound stdio MCP",
  { skip: !configured, timeout: 60000 },
  async () => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = "browser_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: url });
    await admin.query("CREATE SCHEMA " + schema);
    const isolated = new URL(url);
    isolated.searchParams.set("options", "-c search_path=" + schema);
    Object.assign(process.env, {
      DATABASE_URL: isolated.toString(),
      LUX_RUNTIME: "local",
      LUX_TEST_TRANSPORT: "1",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    const pool = database();
    const store = new PostgresStore("clerk:browser_" + randomUUID());
    const requests: string[] = [];
    const control: string[] = [];
    let origin = "";
    let resourceExists = false;
    let writeStarted!: () => void;
    const pendingWrite = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    let cancellationRecorded!: () => void;
    const journaled = new Promise<void>((resolve) => {
      cancellationRecorded = resolve;
    });
    const server = createServer(async (req, res) => {
      if (req.url?.startsWith("/api/worker/")) {
        const parts: Buffer[] = [];
        for await (const part of req) parts.push(Buffer.from(part));
        let response: Response;
        try {
          response = await workerAPI(
            new Request(origin + req.url, {
              method: "POST",
              headers: {
                authorization: req.headers.authorization || "",
                "content-type": "application/json",
              },
              body: Buffer.concat(parts),
            }),
            "native-browser",
          );
        } catch (error) {
          response = failure(error);
        }
        const payload = JSON.parse(Buffer.concat(parts).toString());
        control.push(payload.method);
        if (
          response.ok &&
          payload.method === "update" &&
          payload.args[0] === "run" &&
          payload.args[2]?.uncertainWrite
        )
          cancellationRecorded();
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
        return;
      }
      requests.push(req.method + " " + req.url);
      if (req.url === "/uncertain") {
        writeStarted();
        return;
      }
      if (req.url === "/uncertain-form") {
        res
          .writeHead(200, { "content-type": "text/html" })
          .end(
            '<form action="/uncertain" method="post"><button>Write</button></form>',
          );
        return;
      }
      if (req.url === "/delete") {
        resourceExists = false;
        res
          .writeHead(200, { "content-type": "text/html" })
          .end("<h1>Deleted</h1>");
        return;
      }
      if (req.url === "/resource") {
        res
          .writeHead(resourceExists ? 200 : 404, {
            "content-type": "application/json",
          })
          .end("{}");
        return;
      }
      if (req.url === "/saved") {
        resourceExists = true;
        let text = "";
        for await (const part of req) text += part;
        res
          .writeHead(200, { "content-type": "text/html" })
          .end(
            "<h1>Saved</h1><p>" +
              text +
              '</p><form action="/delete" method="post"><button id="delete">Delete</button></form>',
          );
        return;
      }
      res
        .writeHead(200, { "content-type": "text/html" })
        .end(
          '<h1>Browser fixture</h1><form action="/saved" method="post"><label>Apartment<input id="apartment" name="apartment"></label><input type="password" value="private-password"><button>Save</button></form>',
        );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    process.env.APP_ORIGIN = origin;
    const browserEnv: Record<string, string> = {
      ...(process.env as Record<string, string>),
      LUX_BROWSER_ORIGIN: origin,
      LUX_TEST_USERNAME: "fixture-user",
      LUX_TEST_PASSWORD: "private-password",
      LUX_BROWSER_OUTPUT_DIR: "test-results/queue/native-browser/outputs",
    };
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["dist/native-browser.cjs"],
      env: browserEnv,
    });
    const client = new Client({ name: "lux-browser-e2e", version: "1" });
    try {
      await migrate(pool);
      const project = await store.insert(
        "project",
        projectSchema.parse({
          origin,
          allowLocal: true,
          name: "Browser fixture",
        }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          maxActions: 30,
          maxMinutes: 2,
          rules: [{ path: "/*", methods: ["GET", "HEAD", "POST", "DELETE"] }],
          requireCleanup: true,
        }),
      );
      const startedAt = new Date().toISOString();
      const run = await store.insert("run", {
        agentId: agent.id,
        snapshot: { project, agent },
        state: "running",
        phase: "explore",
        execution: "openai_hosted",
        model: MODEL,
        actions: 0,
        deadline: Date.now() + 500,
        cleanPasses: 0,
        discoveryVersion: 0,
        verifierSessionIds: [],
        sessionAttempt: randomUUID(),
        sessionId: "session-browser-fixture",
        nativeBrowserStartedAt: startedAt,
      });
      const token = nativeBrowserToken(store.owner, run);
      browserEnv.LUX_BROWSER_OUTPUT_DIR =
        "test-results/queue/native-browser/outputs/" + run.id;
      browserEnv.LUX_BROWSER_RUN_ID = run.id;
      browserEnv.LUX_BROWSER_TOKEN = token;
      assert(!JSON.stringify(redact("token " + token)).includes(token));
      // A failed hosted setup must remain inspectable through MCP. It must not
      // claim readiness, perform target requests, or reveal saved credentials.
      const failedOutput = browserEnv.LUX_BROWSER_OUTPUT_DIR + "/failed-setup";
      execFileSync("/bin/sh", [
        "-c",
        nativeBrowserSetupCommand(
          "set -eu\nprintf 'fixture setup failure: private-password\\n'\nexit 7",
          failedOutput,
        ),
      ]);
      const failedTransport = new StdioClientTransport({
        command: process.execPath,
        args: ["dist/native-browser.cjs"],
        env: {
          ...browserEnv,
          LUX_BROWSER_OUTPUT_DIR: failedOutput,
          LUX_BROWSER_STARTUP_STATUS: failedOutput + "/browser-startup.json",
        },
      });
      const failedClient = new Client({ name: "failed-startup", version: "1" });
      try {
        await failedClient.connect(failedTransport);
        const failed = await failedClient.callTool({
          name: "browser",
          arguments: { action: "navigate", url: origin },
        });
        assert(failed.isError);
        assert.match(JSON.stringify(failed), /fixture setup failure/);
        assert(!JSON.stringify(failed).includes("private-password"));
        assert.equal(
          (await store.get("run", run.id)).nativeBrowserReadyAt,
          undefined,
        );
        assert.equal((await store.get("run", run.id)).actions, 0);
        assert.deepEqual(requests, []);
        const context = await readFile(
          failedOutput + "/failure-context.json",
          "utf8",
        );
        assert.match(context, /fixture setup failure/);
        assert.equal(JSON.parse(context).exitCode, 7);
        assert(!context.includes("private-password"));
        for (const file of ["setup.log", "browser-startup.json"]) {
          assert(
            !(await readFile(failedOutput + "/" + file, "utf8")).includes(
              "private-password",
            ),
          );
        }
      } finally {
        await failedClient.close();
      }
      await client.connect(transport);
      const tools = await client.listTools();
      assert(tools.tools.some((tool) => tool.name === "browser"));
      const call = async (args: Record<string, unknown>) => {
        const result = await client.callTool({
          name: "browser",
          arguments: args,
        });
        assert(!result.isError, JSON.stringify(result));
        return result;
      };
      const navigate = await call({ action: "navigate", url: origin });
      assert.match(JSON.stringify(navigate), /Browser fixture/);
      const original = (await store.forRun("evidence", run.id)).find(
        (item) => item.kind === "browser",
      )!;
      const actionsBeforeRead = (await store.get("run", run.id)).actions;
      const full = await client.callTool({
        name: "read_evidence",
        arguments: { evidenceId: original.id },
      });
      assert(!full.isError, JSON.stringify(full));
      const fullText = (full.content as { type: string; text?: string }[]).find(
        (part) => part.type === "text",
      )!.text!;
      assert.deepEqual(
        JSON.parse(fullText).observation.controls,
        original.observation.controls,
      );
      assert.equal((await store.get("run", run.id)).actions, actionsBeforeRead);
      const foreignRun = await store.insert("run", {
        ...run,
        state: "completed",
      });
      const foreignEvidence = await store.insert("evidence", {
        ...original,
        runId: foreignRun.id,
        trace: undefined,
      });
      assert(
        (
          await client.callTool({
            name: "read_evidence",
            arguments: { evidenceId: foreignEvidence.id },
          })
        ).isError,
      );
      const ready = await store.get("run", run.id);
      assert(ready.nativeBrowserReadyAt);
      assert(
        ready.deadline > Date.now() + 100000,
        "Browser setup must not consume the execution window",
      );
      const during = async (task: () => Promise<unknown>) => {
        control.length = 0;
        await task();
        return [...control];
      };
      const controlRequests = {
        check: await during(async () => {
          const result = await client.callTool({
            name: "http_request",
            arguments: { method: "GET", url: origin + "/resource" },
          });
          assert(!result.isError, JSON.stringify(result));
        }),
        page: await during(() => call({ action: "navigate", url: origin })),
        reload: await during(() => call({ action: "reload" })),
      };
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/control-requests.json",
        JSON.stringify(controlRequests, null, 2) + "\n",
      );
      assert.deepEqual(controlRequests.check, ["reserveAction", "insert"]);
      for (const methods of Object.values(controlRequests))
        assert(!methods.includes("get"), methods.join());
      // The browser keeps the run it read first, so it must learn a new deadline.
      const { deadline } = await store.get("run", run.id);
      await store.update("run", run.id, { deadline: Date.now() + 1500 });
      const waited = Date.now();
      const late = await client.callTool({
        name: "browser",
        arguments: { action: "wait", selector: "#missing" },
      });
      assert(late.isError);
      assert(Date.now() - waited < 5000, "The wait must end at the deadline.");
      await store.update("run", run.id, { deadline });
      await call({ action: "wait", selector: "#apartment" });
      const unregistered = await client.callTool({
        name: "browser",
        arguments: { action: "click", selector: "button" },
      });
      assert(
        unregistered.isError ||
          /Register disposable resource cleanup/.test(
            JSON.stringify(unregistered),
          ),
      );
      assert.equal(
        requests.filter((request) => request === "POST /saved").length,
        0,
      );
      await call({ action: "navigate", url: origin });
      const registered = await client.callTool({
        name: "register_cleanup",
        arguments: {
          label: "Saved fixture",
          method: "POST",
          url: origin + "/delete",
          verifyUrl: origin + "/resource",
          absentStatus: 404,
        },
      });
      assert(!registered.isError, JSON.stringify(registered));
      const resource = (await store.forRun("resource", run.id))[0]!;
      await call({ action: "fill", selector: "#apartment", value: "4B" });
      await call({ action: "click", selector: "button" });
      const saved = await call({ action: "inspect" });
      assert.match(JSON.stringify(saved), /apartment=4B/);
      const screenshot = await call({ action: "screenshot" });
      assert(
        (screenshot.content as { type: string }[]).some(
          (item) => item.type === "image",
        ),
      );
      const evidence = await store.forRun("evidence", run.id);
      assert(
        evidence.some(
          (item) => item.kind === "browser" && item.observation.screenshot,
        ),
      );
      assert(!JSON.stringify(evidence).includes("private-password"));
      const prematureCleanup = await client.callTool({
        name: "verify_cleanup",
        arguments: { resourceId: resource.id },
      });
      assert(prematureCleanup.isError);
      await call({ action: "click", selector: "#delete" });
      const cleanup = await client.callTool({
        name: "verify_cleanup",
        arguments: { resourceId: resource.id },
      });
      assert(!cleanup.isError, JSON.stringify(cleanup));
      assert.equal(
        (await store.get("resource", resource.id)).state,
        "complete",
      );
      await store.update("run", run.id, { state: "paused" });
      const paused = await client.callTool({
        name: "browser",
        arguments: { action: "navigate", url: origin },
      });
      assert(paused.isError);
      const pausedCheck = await client.callTool({
        name: "http_request",
        arguments: { method: "GET", url: origin + "/while-paused" },
      });
      assert(pausedCheck.isError);
      assert(!requests.some((request) => request === "GET /while-paused"));
      assert.equal(
        requests.filter((request) => request === "POST /saved").length,
        1,
      );
      await store.update("run", run.id, { state: "running" });
      await call({
        action: "navigate",
        url: origin + "/uncertain-form",
        identity: "cancellation",
      });
      const uncertainResource = await client.callTool({
        name: "register_cleanup",
        arguments: {
          label: "Uncertain fixture write",
          identity: "cancellation",
          method: "POST",
          url: origin + "/delete",
          verifyUrl: origin + "/resource",
          absentStatus: 404,
        },
      });
      assert(!uncertainResource.isError, JSON.stringify(uncertainResource));
      const controller = new AbortController();
      const writing = client.callTool(
        {
          name: "browser",
          arguments: {
            action: "click",
            selector: "button",
            identity: "cancellation",
          },
        },
        undefined,
        { signal: controller.signal },
      );
      await pendingWrite;
      controller.abort();
      await assert.rejects(writing);
      await journaled;
      assert.equal((await store.get("run", run.id)).uncertainWrite, true);
      assert.equal(
        requests.filter((request) => request === "POST /uncertain").length,
        1,
      );
      assert(
        (await store.forRun("resource", run.id)).some(
          (item) => item.state === "pending",
        ),
      );
      await client.close();
      const closed = JSON.parse(
        await readFile(
          browserEnv.LUX_BROWSER_OUTPUT_DIR + "/browser-closed.json",
          "utf8",
        ),
      );
      assert.equal(closed.runId, run.id);
      assert.equal(closed.closed, true);
      const rpc = async (bearer: string, method: string, args: unknown[]) =>
        fetch(origin + "/api/worker/native-browser", {
          method: "POST",
          headers: {
            authorization: "Bearer " + bearer,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            runId: run.id,
            requestId: randomUUID(),
            method,
            args,
          }),
        });
      assert.equal(
        (await rpc(token, "get", ["run", randomUUID()])).status,
        403,
      );
      assert.equal(
        (await rpc(token + "bad", "get", ["run", run.id])).status,
        401,
      );
      assert.equal(
        (await rpc(token, "update", ["run", run.id, { state: "completed" }]))
          .status,
        403,
      );
      const expired = nativeBrowserToken(store.owner, {
        ...run,
        createdAt: "2020-01-01T00:00:00.000Z",
      });
      assert.equal((await rpc(expired, "get", ["run", run.id])).status, 401);
      // Counting a browser call must not write a new copy of the run record.
      const runVersion = async () =>
        (
          await pool.query(
            "SELECT xmin::text AS version, data ? 'nativeBrowserRequests' AS counted FROM lux_records WHERE owner=$1 AND kind='run' AND id=$2",
            [store.owner, run.id],
          )
        ).rows[0];
      const browserCalls = async () =>
        (
          await pool.query(
            "SELECT count FROM lux_browser_requests WHERE owner=$1 AND run_id=$2",
            [store.owner, run.id],
          )
        ).rows[0]?.count;
      const before = await runVersion();
      assert.equal((await rpc(token, "get", ["run", run.id])).status, 200);
      assert.deepEqual(await runVersion(), before);
      assert.equal(before.counted, false);
      assert((await browserCalls()) > 1, "Browser calls are counted per run.");
      await pool.query(
        "UPDATE lux_browser_requests SET count=10000 WHERE owner=$1 AND run_id=$2",
        [store.owner, run.id],
      );
      assert.equal((await rpc(token, "get", ["run", run.id])).status, 429);
      // A new browser session starts with a fresh allowance.
      const attempt = randomUUID();
      const restarted = await store.update("run", run.id, {
        sessionAttempt: attempt,
      });
      assert.equal(
        (
          await rpc(nativeBrowserToken(store.owner, restarted), "get", [
            "run",
            run.id,
          ])
        ).status,
        200,
      );
      assert.equal(await browserCalls(), 1);
      await store.update("run", run.id, { sessionAttempt: randomUUID() });
      assert.equal((await rpc(token, "get", ["run", run.id])).status, 401);
      await mkdir("test-results/queue/native-browser", { recursive: true });
      await writeFile(
        "test-results/queue/native-browser/receipt.json",
        JSON.stringify(
          {
            passed: true,
            command: "node --test test/native-browser.test.ts",
            paidCalls: 0,
            requests,
            evidenceCount: evidence.length,
            browserReadyAt: ready.nativeBrowserReadyAt,
            crossRunDenied: true,
            staleAttemptDenied: true,
            forgedTokenDenied: true,
            runMutationDenied: true,
            cancellationJournaled: true,
            uncertainWriteAttempts: 1,
            cleanupVerified: true,
            browserClosed: true,
            requestLimitEnforced: true,
            requestLimitResetsPerSession: true,
            runRecordUnchangedByBrowserCall: before.version,
            failedSetupInspectable: true,
          },
          null,
          2,
        ),
      );
    } finally {
      await client.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pool.end();
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
      await admin.end();
    }
  },
);
