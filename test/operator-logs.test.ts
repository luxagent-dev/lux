// Real hosted API/MCP -> PostgreSQL quota -> HTTP query transport. No paid calls.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { workerAPI } from "../src/worker-api.ts";
import { ingestDiscordLogs } from "../src/operational-log-ingest.ts";
import { signDiscordAction } from "../src/discord-action-request.ts";
import { Runner } from "../src/runner.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { digest } from "../src/secrets.ts";

test(
  "only an operator with explicit log access can search; quotas survive callers",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `logs_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    process.env.LUX_OPERATOR_USER_IDS = "user_platform_owner";
    process.env.LUX_LOG_PROJECT_ID = "prj_testLux";
    process.env.AXIOM_QUERY_TOKEN = "test-query-token";
    process.env.APP_ORIGIN = "https://lux.example.test";
    const pool = database();
    const owner = "clerk:user_platform_owner";
    const store = new PostgresStore(owner);
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => {
      calls++;
      return Response.json({
        status: { isPartial: false },
        tables: [
          { fields: [{ name: "message" }], columns: [["Worker failed"]] },
        ],
      });
    });
    const access = { id: "owner-logs-test", owner, scopes: ["observe"] };
    const request = () =>
      new Request("https://lux.example.test/api/v1/operator/logs/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "worker" }),
      });
    try {
      await migrate(pool);
      const redirect = await hostedAPI(
        new Request("https://lux.example.test/api/operator/logs/open"),
        owner,
        undefined,
        store,
      );
      assert.equal(redirect.status, 303);
      assert.equal(redirect.headers.get("location"), "https://app.axiom.co/");
      const result = await hostedAPI(request(), owner, access, store);
      assert.equal(result.status, 200);
      assert.equal((await result.json()).events[0].message, "Worker failed");
      for (const rejected of [
        { ...access, scopes: ["read"] },
        { ...access, owner: "clerk:user_customer" },
      ]) {
        try {
          await hostedAPI(request(), rejected.owner, rejected, store);
          assert.fail("Search permitted");
        } catch (error) {
          assert.equal(failure(error).status, 403);
        }
      }
      assert.equal(calls, 1);
      const mcp = await callCustomerTool(
        "lux_post_operator_logs_search",
        { body: { text: "worker" } },
        access,
        undefined,
        (req, account, token) => hostedAPI(req, account, token, store),
      );
      assert.equal(mcp.isError, false);
      assert.equal(
        JSON.parse(mcp.content[0]!.text as string).result.events[0].message,
        "Worker failed",
      );
      process.env.LUX_OPERATOR_USER_IDS = "";
      await assert.rejects(
        hostedAPI(request(), owner, access, store),
        /Operator/,
      );
      process.env.LUX_OPERATOR_USER_IDS = "user_platform_owner";
      await store.query("UPDATE lux_operational_limits SET daily_count=200");
      try {
        await hostedAPI(request(), owner, access, store);
        assert.fail("Quota bypassed");
      } catch (error) {
        assert.equal(failure(error).status, 429);
      }
      assert.equal(calls, 2);
      // Real worker authorization overrides source-supplied run and service IDs.
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({ projectId: project.id, task: "Check sign-in" }),
      );
      const run = await new Runner(store).startRun(agent.id);
      const workerToken = "private-worker-token",
        attempt = randomUUID();
      await store.query(
        "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,state,attempt_id,expires_at) VALUES($1,$2,$3,'private-box','active',$4,now()+interval '1 hour')",
        [run.id, owner, digest(workerToken), attempt],
      );
      const emitted: any[] = [];
      t.mock.method(console, "error", (line: unknown) => {
        if (typeof line === "string" && line.startsWith("{"))
          emitted.push(JSON.parse(line));
      });
      const event = {
        _time: new Date().toISOString(),
        id: randomUUID(),
        level: "error",
        message: "Worker crash",
        error: {
          name: "Error",
          message: "Worker crashed",
          stack:
            "Error: Worker crashed\n" + "    at worker.ts:1:1\n".repeat(500),
        },
        runId: randomUUID(),
        service: "forged",
        detail: { password: "private-password", body: "private-body" },
      };
      const workerRequest = (token: string) =>
        new Request("https://lux.example.test/api/worker/logs", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            runId: run.id,
            requestId: randomUUID(),
            method: "batch",
            args: [[event]],
          }),
        });
      assert.equal(
        (await workerAPI(workerRequest(workerToken), "logs")).status,
        200,
      );
      const workerLog = emitted.find(
        (record) => record.message === "Worker crash",
      );
      assert.equal(workerLog.runId, run.id);
      assert.equal(workerLog.owner, owner);
      assert.equal(workerLog.attemptId, attempt);
      assert.equal(workerLog.service, "lux-worker");
      assert.equal(workerLog.error.message, "Worker crashed");
      assert(workerLog.error.stack.includes("worker.ts:1:1"));
      assert(Buffer.byteLength(JSON.stringify(workerLog)) < 3500);
      assert(!JSON.stringify(workerLog).includes("private-password"));
      assert(!JSON.stringify(workerLog).includes("private-body"));
      await assert.rejects(
        workerAPI(workerRequest("wrong"), "logs"),
        /authorization/,
      );
      process.env.DISCORD_BOT_TOKEN = "private-discord-test-token";
      const body = JSON.stringify([event]),
        timestamp = String(Date.now());
      const botRequest = (signature: string) =>
        new Request("https://lux.example.test/api/integrations/discord/logs", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-lux-timestamp": timestamp,
            "x-lux-signature": signature,
          },
          body,
        });
      await assert.rejects(
        ingestDiscordLogs(botRequest("invalid"), store),
        /invalid/,
      );
      const bot = await ingestDiscordLogs(
        botRequest(
          signDiscordAction(body, timestamp, process.env.DISCORD_BOT_TOKEN),
        ),
        store,
      );
      assert.equal(bot.accepted, 1);
      assert(
        emitted.some(
          (record) =>
            record.message === "Worker crash" &&
            record.service === "lux-discord",
        ),
      );
      await mkdir("test-results/owner-logs", { recursive: true });
      await writeFile(
        "test-results/owner-logs/access.json",
        JSON.stringify(
          {
            passed: true,
            paidCalls: 0,
            search: "Worker failed",
            transportCalls: calls,
            workerForwarding: "authenticated and correlated",
            botForwarding: "signed and verified",
            denied: [
              "ordinary read token",
              "customer account",
              "revoked operator",
              "daily quota",
            ],
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
      delete process.env.LUX_OPERATOR_USER_IDS;
      delete process.env.AXIOM_QUERY_TOKEN;
      delete process.env.DISCORD_BOT_TOKEN;
    }
  },
);
