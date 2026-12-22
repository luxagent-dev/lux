// Failure modes: one request writes several lines for the same request ID and
// spends the per-minute log budget twice; the single line loses the run or
// status that only the inner layer knew; worker heartbeats log at info on
// every beat; a failing request loses its error or logs it more than once;
// a slow query that succeeds leaves no line, or its line exposes the SQL
// or says only "SELECT", so nobody can tell which query to fix.
// A run that fails logs only "failed", so its cause needs the customer's own
// records; or the line for a blocked run copies text the agent wrote.
// A refused request logs its status alone: an expired token, a bad approval,
// or an MCP message the protocol library rejects leaves no cause, account, or
// tool name; or the line repeats a token or a value the customer sent.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { failure, hostedAPI, requestDiagnostics } from "../src/hosted-api.ts";
import { workerAPI } from "../src/worker-api.ts";
import { callCustomerTool, customerMCP } from "../src/customer-mcp.ts";
import { customerAccount } from "../src/customer-account.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { digest } from "../src/secrets.ts";
import { nativeBrowserToken } from "../src/native-browser-access.ts";

test(
  "each request writes one log line, heartbeats none, and slow queries their own",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `logs_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      APP_ORIGIN: "https://lux.test",
    });
    delete process.env.LUX_LOG_LEVEL;
    const pool = database();
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    await migrate(pool);
    const owner = `clerk:user_${randomUUID().replaceAll("-", "")}`;
    const store = new PostgresStore(owner);
    const project = await store.insert(
      "project",
      projectSchema.parse({ origin: "https://example.test" }),
    );
    const agent = await store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, mode: "vanilla" }),
    );
    const run = await store.insert("run", {
      agentId: agent.id,
      snapshot: { project, agent },
      state: "running",
      phase: "explore",
      actions: 0,
      verifierSessionIds: [],
      deadline: Date.now() + 600000,
      cleanPasses: 0,
      discoveryVersion: 1,
    });
    const token = randomBytes(32).toString("hex");
    await store.query(
      "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,state,expires_at) VALUES($1,$2,$3,'unused',$4,'active',now()+interval '10 minutes')",
      [run.id, owner, digest(token), randomUUID()],
    );

    const lines: Record<string, any>[] = [];
    for (const method of ["log", "warn", "error"] as const)
      t.mock.method(console, method, (line: string) => {
        try {
          lines.push(JSON.parse(line));
        } catch {
          // Not a structured log line.
        }
      });
    // The same composition as the production route handlers.
    const customer = (path: string, apiStore = store) => {
      const request = new Request(`https://lux.test/api/v1${path}`);
      return requestDiagnostics(request, async () => {
        try {
          return await hostedAPI(
            request,
            owner,
            { id: "test", owner, scopes: ["read"] },
            apiStore,
          );
        } catch (error) {
          return failure(error);
        }
      });
    };
    const worker = (operation: string, auth = token, args: string[] = []) => {
      const request = new Request(`https://lux.test/api/worker/${operation}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${auth}`,
        },
        body: JSON.stringify({
          runId: run.id,
          requestId: randomUUID(),
          method: "get",
          args,
        }),
      });
      return requestDiagnostics(request, async () => {
        try {
          return await workerAPI(request, operation);
        } catch (error) {
          return failure(error);
        }
      });
    };
    const logged = (response: Response) => {
      const id = response.headers.get("X-Lux-Request-Id");
      assert.match(id || "", /^[a-f0-9-]{36}$/);
      return lines.filter((line) => line.requestId === id);
    };
    const receipt: Record<string, unknown> = {};

    const list = await customer("/projects");
    assert.equal(list.status, 200);
    const listLines = logged(list);
    receipt.customerRead = listLines;
    assert.equal(listLines.length, 1, JSON.stringify(listLines));
    assert.equal(listLines[0]!.level, "info");
    assert.equal(listLines[0]!.detail.status, 200);

    const runRead = await customer(`/runs/${run.id}`);
    assert.equal(runRead.status, 200);
    const runLines = logged(runRead);
    receipt.runRead = runLines;
    assert.equal(runLines.length, 1, JSON.stringify(runLines));
    assert(JSON.stringify(runLines[0]).includes(run.id));

    const beat = await worker("heartbeat");
    assert.equal(beat.status, 200, await beat.clone().text());
    const beatLines = logged(beat);
    receipt.heartbeat = beatLines;
    assert.deepEqual(beatLines, []);

    // A browser step sends several requests a second. One that works leaves no
    // line, so it cannot push out the lines that matter; one that fails names
    // its run and account.
    const browsing = await store.update("run", run.id, {
      sessionId: "session_browser",
      sessionAttempt: randomUUID(),
    });
    const browserToken = nativeBrowserToken(owner, browsing);
    const step = await worker("native-browser", browserToken, ["run", run.id]);
    assert.equal(step.status, 200, await step.clone().text());
    // A busy machine can make the step slow, which does earn a line.
    assert(logged(step).every((line) => line.detail.durationMs >= 1000));
    const outside = await worker("native-browser", browserToken, [
      "run",
      randomUUID(),
    ]);
    assert.equal(outside.status, 403);
    const outsideLines = logged(outside);
    receipt.refusedBrowserStep = outsideLines;
    assert.equal(outsideLines.length, 1);
    assert.equal(outsideLines[0]!.level, "warn");
    assert.equal(outsideLines[0]!.runId, run.id);
    assert.equal(outsideLines[0]!.owner, owner);

    const denied = await worker("heartbeat", "wrong");
    assert.equal(denied.status, 401);
    const deniedLines = logged(denied);
    receipt.deniedHeartbeat = deniedLines;
    assert.equal(deniedLines.length, 1, JSON.stringify(deniedLines));
    assert.equal(deniedLines[0]!.level, "warn");

    // MCP answers HTTP 200 for a failed tool; the line keeps the tool's status.
    const toolRequest = new Request("https://lux.test/mcp", { method: "POST" });
    const tool = await requestDiagnostics(toolRequest, async () =>
      Response.json(
        await callCustomerTool(
          "lux_get_projects_by_id",
          { id: randomUUID() },
          { id: "test", owner, scopes: ["read"] },
        ),
      ),
    );
    assert.equal(tool.status, 200);
    const toolLines = logged(tool);
    receipt.missingProjectTool = toolLines;
    assert.equal(toolLines.length, 1, JSON.stringify(toolLines));
    assert.equal(toolLines[0]!.level, "warn");
    assert.equal(toolLines[0]!.detail.status, 404);

    assert.equal(toolLines[0]!.detail.tool, "lux_get_projects_by_id");
    assert.equal(toolLines[0]!.error.message, "project not found.");

    // Refused before any inner layer runs: the line still gives the cause.
    const secretToken = `lux_${randomBytes(32).toString("base64url")}`;
    const signedOut = await requestDiagnostics(
      new Request("https://lux.test/api/v1/projects", {
        headers: { authorization: `Bearer ${secretToken}` },
      }),
      async () => {
        try {
          await customerAccount(
            new Request("https://lux.test/api/v1/projects", {
              headers: { authorization: `Bearer ${secretToken}` },
            }),
          );
          return Response.json({});
        } catch (error) {
          return failure(error);
        }
      },
    );
    assert.equal(signedOut.status, 401);
    const signedOutLines = logged(signedOut);
    receipt.expiredToken = signedOutLines;
    assert.equal(signedOutLines.length, 1, JSON.stringify(signedOutLines));
    assert.equal(signedOutLines[0]!.level, "warn");
    assert.match(signedOutLines[0]!.error.message, /API token is invalid/);
    assert(!JSON.stringify(signedOutLines).includes(secretToken));

    // The protocol library refuses some messages itself, before any Lux tool.
    const mcp = (body: unknown, version = "2025-06-18") => {
      const request = new Request("https://lux.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": version,
        },
        body: JSON.stringify(body),
      });
      return requestDiagnostics(request, () =>
        customerMCP(request, { id: "test", owner, scopes: ["read"] }),
      );
    };
    const oldClient = await mcp(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      "2031-01-01",
    );
    assert.equal(oldClient.status, 400);
    const oldClientLines = logged(oldClient);
    receipt.unsupportedProtocol = oldClientLines;
    assert.equal(oldClientLines.length, 1, JSON.stringify(oldClientLines));
    assert.equal(oldClientLines[0]!.owner, owner);
    assert.match(
      oldClientLines[0]!.error.message,
      /Unsupported protocol version: 2031-01-01/,
    );
    const unreadable = await mcp({ hello: "private-customer-value" });
    assert.equal(unreadable.status, 400);
    const unreadableLines = logged(unreadable);
    receipt.unreadableMessage = unreadableLines;
    assert.equal(unreadableLines.length, 1, JSON.stringify(unreadableLines));
    assert(unreadableLines[0]!.error.message);
    assert(!JSON.stringify(unreadableLines).includes("private-customer-value"));

    // Only the slow query earns its own line, tied to the request it delayed.
    const slow = await requestDiagnostics(
      new Request("https://lux.test/api/v1/projects"),
      async () => {
        await store.query("SELECT 1 AS quick_marker");
        await store.query(
          "SELECT pg_sleep(1.1) AS private_marker FROM (SELECT count(*) FROM lux_jobs WHERE owner=$1) jobs",
          ["private-value"],
        );
        return Response.json({});
      },
    );
    const slowLines = logged(slow);
    receipt.slowQuery = slowLines;
    assert.deepEqual(
      slowLines.map((line) => [line.message, line.level]),
      [
        ["db.query", "warn"],
        ["http.request", "info"],
      ],
    );
    assert.equal(slowLines[0]!.detail["lux.operation"], "SELECT");
    assert(slowLines[0]!.detail.durationMs >= 1000);
    // Say what it read and whether it waited for a connection, never the SQL.
    assert.equal(slowLines[0]!.detail.tables, "lux_jobs");
    assert.equal(slowLines[0]!.detail.waitedForConnection, false);
    assert(!/private.(marker|value)/.test(JSON.stringify(slowLines)));

    const runLine = async (changes: Parameters<typeof store.update>[2]) => {
      const from = lines.length;
      await store.update("run", run.id, changes);
      const written = lines
        .slice(from)
        .filter((line) => line.message === "run.state");
      assert.equal(written.length, 1, JSON.stringify(written));
      return written[0]!;
    };
    const blockedLine = await runLine({
      state: "blocked",
      stopReason: "Testing blocked",
      error: "The private customer page asks for a code.",
    });
    receipt.runBlocked = blockedLine;
    assert.equal(blockedLine.level, "error");
    assert.equal(blockedLine.detail.reason, "Testing blocked");
    assert(!JSON.stringify(blockedLine).includes("private customer page"));
    await runLine({ state: "stopping", stopReason: "Invalid agent report" });
    // The last step sets only the state. Its line still gives the reason.
    await store.update("run", run.id, {
      error: "The agent report could not be saved: coverage: Required",
    });
    const failedLine = await runLine({ state: "failed" });
    receipt.runFailed = failedLine;
    assert.equal(failedLine.level, "error");
    assert.equal(failedLine.owner, owner);
    assert.equal(failedLine.runId, run.id);
    assert.equal(failedLine.detail.reason, "Invalid agent report");
    assert.equal(
      failedLine.detail.failure,
      "The agent report could not be saved: coverage: Required",
    );
    assert.equal(failedLine.detail.agentId, agent.id);

    const broken = new PostgresStore(owner);
    t.mock.method(broken, "query", () => {
      throw new Error("synthetic database failure");
    });
    const failed = await customer("/projects", broken);
    assert.equal(failed.status, 500);
    const failedLines = logged(failed);
    receipt.serverFailure = failedLines;
    assert.equal(failedLines.length, 1, JSON.stringify(failedLines));
    assert.equal(failedLines[0]!.level, "error");
    assert.equal(failedLines[0]!.error.message, "synthetic database failure");

    await mkdir("test-results/observability", { recursive: true });
    await writeFile(
      "test-results/observability/request-logs.json",
      JSON.stringify(
        { command: "node --test test/request-logs.test.ts", ...receipt },
        null,
        2,
      ),
    );
  },
);
