import { historicalWorker } from "./historical-worker.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { database, PostgresStore } from "../src/postgres.ts";
import { migrate } from "../scripts/migrate.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { customerRequest } from "../src/customer-requests.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { workerAPI } from "../src/worker-api.ts";
import {
  remoteConnection,
  remoteStore,
  RemoteAgentsAPI,
} from "../src/remote.ts";
import { WORKER_PROTOCOL } from "../src/worker-protocol.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Finding, Run } from "../src/domain.ts";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";
import { seal, unseal } from "../src/secrets.ts";
import { Podman, podman } from "../src/podman.ts";
import { dispatch } from "../src/dispatch.ts";
import {
  receiveGithubWebhook,
  saveDeploymentRule,
  verifyGithubWebhook,
} from "../src/github-deployments.ts";
import { saveWebhook, queueRunNotifications } from "../src/outgoing-webhook.ts";
import { enqueueScheduled } from "../src/hosted-runs.ts";

class NoModel extends AgentsAPI {
  override async create(): Promise<never> {
    throw new Error("Model session forbidden in replay.");
  }
}

test(
  "production API/MCP and worker RPC persist regression results and enforce owner, scope, limits and evidence",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const container = process.env.LUX_REGRESSION_CONTAINER === "1";
    const workers = container ? new Podman() : undefined;
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    Object.assign(process.env, {
      DATABASE_URL: url,
      LUX_RUNTIME: container ? "local" : "hosted",
      LUX_TEST_TRANSPORT: "1",
      LUX_CSRF_SECRET: randomBytes(32).toString("hex"),
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "local-test",
      CLERK_SECRET_KEY: "local-test",
      CLERK_WEBHOOK_SIGNING_SECRET: "local-test",
      CRON_SECRET: "local-test",
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "local-test",
      AWS_SECRET_ACCESS_KEY: "local-test-only",
      S3_BUCKET: "lux-test",
    });
    delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
    const pool = database();
    await migrate(pool);
    const objects = new Map<string, Buffer>();
    let activeReads = 0;
    let peakReads = 0;
    const s3 = createServer(async (req, res) => {
      assert.match(req.headers.authorization || "", /^AWS4-HMAC-SHA256 /);
      const key = req.url!.split("?")[0]!;
      if (req.method === "PUT") {
        assert.equal(req.headers["x-amz-server-side-encryption"], "AES256");
        // Run evidence is write-once; operations records are replaced.
        assert(
          key.includes("/__operations__/") || !objects.has(key),
          "Evidence must be immutable.",
        );
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        objects.set(key, Buffer.concat(chunks));
        res.writeHead(200, { ETag: '"test"' }).end();
      } else if (req.method === "GET") {
        activeReads++;
        peakReads = Math.max(peakReads, activeReads);
        res.once("finish", () => activeReads--);
        await new Promise((resolve) => setTimeout(resolve, 10));
        const body = objects.get(key);
        if (!body) {
          res.writeHead(404).end();
          return;
        }
        res
          .writeHead(200, {
            "content-length": body.length,
            "content-type": "application/json",
          })
          .end(body);
      } else if (req.method === "DELETE") {
        objects.delete(key);
        res.writeHead(204).end();
      } else res.writeHead(405).end();
    });
    await new Promise<void>((r) => s3.listen(0, "127.0.0.1", r));
    process.env.AWS_ENDPOINT_URL_S3 = `http://127.0.0.1:${(s3.address() as { port: number }).port}`;
    let fixed = false;
    const target = createServer((_req, res) => {
      res.writeHead(fixed ? 401 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access: fixed ? "denied" : "private" }));
    });
    await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
    const targetOrigin = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
    const owner = "regression-test:" + randomUUID();
    const store = new PostgresStore(owner);
    await store.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [owner, seal("sk-test-legacy-regression", `${owner}:openai`)],
    );
    const runner = new Runner(store, new NoModel());
    const api = new NoModel();
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = new Request(process.env.APP_ORIGIN! + req.url, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        ...(["GET", "HEAD"].includes(req.method!)
          ? {}
          : { body: Buffer.concat(chunks) }),
      });
      let response: Response;
      try {
        response = await workerAPI(request, req.url!.split("/").at(-1)!, api);
      } catch (error) {
        response = failure(error);
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    process.env.APP_ORIGIN = origin;
    if (container) {
      process.env.LUX_LOCAL_INSTANCE = `lux-local-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      process.env.LUX_WORKER_ORIGIN = `http://host.containers.internal:${(server.address() as { port: number }).port}`;
      if (process.platform !== "linux")
        await podman([
          "network",
          "create",
          "--label",
          `lux_instance=${process.env.LUX_LOCAL_INSTANCE}`,
          `${process.env.LUX_LOCAL_INSTANCE}-workers`,
        ]);
    }
    const access = {
      id: randomUUID(),
      owner,
      scopes: ["read", "write", "run", "cleanup"],
    };
    const receipts: unknown[] = [];
    async function request(
      path: string,
      method = "GET",
      body?: unknown,
      scopes = access.scopes,
      key = randomUUID(),
      who = owner,
    ) {
      const req = new Request(origin + "/api/v1" + path, {
        method,
        headers: { "content-type": "application/json", "idempotency-key": key },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      try {
        return await customerRequest(
          req,
          { ...access, owner: who, scopes },
          (buffered, shared) =>
            hostedAPI(buffered, who, { ...access, owner: who, scopes }, shared),
        );
      } catch (error) {
        return failure(error);
      }
    }
    try {
      const project = await store.insert(
        "project",
        projectSchema.parse({
          name: "Regression target",
          origin: targetOrigin,
          allowLocal: true,
        }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          mode: "first",
          projectId: project.id,
          name: "Account access",
          task: "Anonymous access must return 401.",
          rules: [{ path: "/account", methods: ["GET"] }],
          maxActions: 40,
          maxMinutes: 2,
        }),
      );
      let source = await runner.startRun(agent.id);
      source = await store.update("run", source.id, { state: "running" });
      const first = await runner.executor.http(source, {
        identity: "explorer",
        url: targetOrigin + "/account",
        method: "GET",
      });
      // A large evidence list must preserve order and contents without an
      // unbounded burst of storage downloads. No provider calls are involved.
      for (let i = 0; i < 17; i++) {
        const { id: _id, createdAt: _createdAt, ...copy } = first;
        await store.insert("evidence", copy);
      }
      peakReads = 0;
      const hydrated = await store.forRun("evidence", source.id);
      assert.equal(hydrated.length, 18);
      assert.equal(hydrated[0]!.id, first.id);
      assert(
        hydrated.every((e) => e.observation.body === first.observation.body),
      );
      assert(
        peakReads <= 8,
        `Evidence hydration started ${peakReads} simultaneous downloads.`,
      );
      const bulkHydration = { records: hydrated.length, peakReads };
      await runner.tool(source, "coverage", {
        key: "account",
        description: "Anonymous access",
        status: "planned",
        evidenceIds: [first.id],
      });
      const candidate = (await runner.tool(source, "candidate", {
        title: "Anonymous account access",
        severity: "high",
        surface: "/account",
        expected: "HTTP 401",
        actual: "HTTP 200",
        basis: agent.task,
        steps: "GET /account without credentials",
        assertion: { field: "status", operator: "equals", value: 401 },
        evidenceIds: [first.id],
      })) as Finding;
      source = await store.update("run", source.id, {
        state: "verifying",
        phase: "verify",
      });
      const verified = await runner.executor.http(source, {
        identity: "verifier",
        url: targetOrigin + "/account",
        method: "GET",
      });
      const history = (await runner.tool(source, "known_findings", {
        surface: "/account",
      })) as { revision: number };
      await runner.tool(source, "verdict", {
        decision: "confirmed",
        actual: "HTTP 200",
        steps: "GET /account without credentials",
        explanation: "Independent anonymous context reproduced access.",
        evidenceIds: [verified.id],
        knownFindingsRevision: history.revision,
      });
      await store.update("run", source.id, { completionRequested: true });
      for (
        let i = 0;
        i < 4 && (await store.get("run", source.id)).state !== "completed";
        i++
      )
        await runner.step(source.id);
      assert.equal((await store.get("run", source.id)).state, "completed");
      const savePath = `/findings/${candidate.id}/regression`;
      assert.equal((await request(savePath, "POST", {}, ["read"])).status, 403);
      assert.equal(
        (
          await request(
            savePath,
            "POST",
            {},
            access.scopes,
            randomUUID(),
            "other:" + randomUUID(),
          )
        ).status,
        404,
      );
      const saveKey = randomUUID();
      const savedResponse = await request(
        savePath,
        "POST",
        {},
        access.scopes,
        saveKey,
      );
      assert.equal(
        savedResponse.status,
        201,
        await savedResponse.clone().text(),
      );
      const saved = await savedResponse.json();
      const retry = await request(savePath, "POST", {}, access.scopes, saveKey);
      assert.equal(retry.headers.get("Idempotency-Replayed"), "true");
      assert.equal((await retry.json()).id, saved.id);
      const preflight = await request(
        `/agents/${saved.id}/preflight`,
        "POST",
        {},
      );
      const preflightResult = await preflight.json();
      assert.equal(
        preflightResult.ready,
        true,
        JSON.stringify(preflightResult),
      );
      assert.equal(
        (
          await request(
            `/regressions/${saved.id}`,
            "PUT",
            { intervalMinutes: 5, maxScheduledRuns: 1 },
            ["write"],
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await request(
            `/regressions/${saved.id}`,
            "PUT",
            { intervalMinutes: 5 },
            access.scopes,
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await request(`/agents/${saved.id}`, "PUT", {
            ...saved,
            rules: [{ path: "/*", methods: ["GET", "POST"] }],
          })
        ).status,
        409,
      );
      const operation = await callCustomerTool(
        "lux_get_regressions_by_id",
        { id: saved.id },
        access,
      );
      assert(!operation.isError);
      assert(JSON.stringify(operation.content).includes(saved.id));
      if (!container)
        await saveWebhook(store, {
          kind: "automation",
          url: "https://example.test/regression",
          secret: "regression-test-secret",
        });
      async function execute(
        expected: string,
        scheduled = false,
        deploymentRun?: Run,
      ) {
        let run: Run;
        if (deploymentRun) run = deploymentRun;
        else if (scheduled) {
          await enqueueScheduled(store, saved.id);
          run = (await store.list("run")).find((r) => r.agentId === saved.id)!;
        } else {
          const key = randomUUID();
          const response = await request(
            `/agents/${saved.id}/runs`,
            "POST",
            {},
            access.scopes,
            key,
          );
          assert.equal(response.status, 201, await response.clone().text());
          run = await response.json();
          assert.equal(
            (
              await (
                await request(
                  `/agents/${saved.id}/runs`,
                  "POST",
                  {},
                  access.scopes,
                  key,
                )
              ).json()
            ).id,
            run.id,
          );
        }
        await historicalWorker(store, run);
        const job = (
          await pool.query("SELECT * FROM lux_jobs WHERE run_id=$1", [run.id])
        ).rows[0]!;
        if (workers) {
          const machine = await workers.create(
            run.id,
            job.attempt_id,
            unseal(job.token_box, run.id),
            new Date(job.expires_at).getTime(),
          );
          await pool.query(
            "UPDATE lux_jobs SET state='active',machine_id=$2,started_at=now() WHERE run_id=$1",
            [run.id, machine.id],
          );
        } else
          await pool.query(
            "UPDATE lux_jobs SET state='active' WHERE run_id=$1",
            [run.id],
          );
        const rpc = remoteConnection(
          origin,
          run.id,
          unseal(job.token_box, run.id),
        );
        await rpc("bootstrap", "get", [
          WORKER_PROTOCOL,
          "verify-fix-v1",
          "login-credentials-v1",
          "continue-run-v1",
          "software-computer-v1",
        ]);
        await assert.rejects(
          () => rpc("provider", "create", []),
          /model|exploration/i,
        );
        if (workers) {
          const deadline = Date.now() + 60000;
          while (
            (await store.get("run", run.id)).state !== "completed" &&
            Date.now() < deadline
          ) {
            const current = await store.get("run", run.id);
            assert(
              !["blocked", "failed"].includes(current.state),
              current.error,
            );
            await new Promise((r) => setTimeout(r, 1000));
          }
          assert.equal((await store.get("run", run.id)).state, "completed");
          await dispatch(workers, api, false);
          assert.equal(
            (await workers.list()).length,
            0,
            "Worker cleanup must remove compute.",
          );
        } else {
          const replay = new Runner(remoteStore(rpc), new RemoteAgentsAPI(rpc));
          try {
            for (let i = 0; i < 12; i++) {
              await replay.step(run.id);
              const current = await store.get("run", run.id);
              if (
                current.state === "verifying" &&
                current.fixEvidenceId &&
                !current.fixResult
              ) {
                const evidence = await store.get(
                  "evidence",
                  current.fixEvidenceId,
                );
                const result = await rpc<Run>("store", "update", [
                  "run",
                  run.id,
                  {
                    fixResult: {
                      status:
                        evidence.observation.status === 401
                          ? "fixed"
                          : "still_failing",
                      evidenceId: evidence.id,
                      comparison: {
                        field: "status",
                        operator: "equals",
                        expected: "Forged expected",
                        actual: "Forged actual",
                        actualTruncated: false,
                        passed: false,
                      },
                    },
                  },
                ]);
                assert.equal(result.fixResult?.comparison?.expected, "401");
                assert.equal(
                  result.fixResult?.comparison?.actual,
                  String(evidence.observation.status),
                );
                assert.equal(
                  result.fixResult?.comparison?.passed,
                  evidence.observation.status === 401,
                );
              }
              if ((await store.get("run", run.id)).state === "completed") break;
            }
            assert.equal((await store.get("run", run.id)).state, "completed");
          } finally {
            await replay.executor.close();
          }
          await pool.query(
            "UPDATE lux_jobs SET state='retired' WHERE run_id=$1",
            [run.id],
          );
        }
        const report = await request(`/regressions/${saved.id}`);
        const attempt = (await report.json()).runs.find(
          (r: { id: string }) => r.id === run.id,
        );
        assert.equal(attempt.result, expected);
        assert.equal(attempt.comparison.field, "status");
        assert.equal(attempt.comparison.operator, "equals");
        assert.equal(attempt.comparison.expected, "401");
        assert.equal(
          attempt.comparison.actual,
          expected === "passed" ? "401" : "200",
        );
        assert.equal(attempt.comparison.passed, expected === "passed");
        if (!container) {
          await queueRunNotifications(store, await store.get("run", run.id));
          await queueRunNotifications(store, await store.get("run", run.id));
          const alerts = await pool.query(
            "SELECT event_payload FROM lux_webhook_deliveries WHERE owner=$1 AND event_type='run.failed' AND event_key=$2",
            [owner, run.id],
          );
          assert.equal(alerts.rowCount, expected === "failed" ? 1 : 0);
          if (alerts.rowCount)
            assert.match(
              alerts.rows[0].event_payload.summary,
              /Regression failed/,
            );
        }
        const exported = await (await request(`/runs/${run.id}/export`)).json();
        assert.deepEqual(exported.run.fixResult.comparison, attempt.comparison);
        assert(exported.evidence.length > 0);
        assert.equal(exported.run.verifierSessionIds.length, 0);
        receipts.push({ expected, attempt, evidence: exported.evidence });
      }
      await execute("failed");
      fixed = true;
      await execute("passed");
      const update = await request(`/regressions/${saved.id}`, "PUT", {
        intervalMinutes: 5,
        maxScheduledRuns: 1,
      });
      assert.equal(update.status, 200);
      await store.update("agent", saved.id, {
        nextRunAt: Date.now() - 1,
        lastScheduledRunAt: Date.now() - 6 * 60000,
      });
      fixed = false;
      await execute("failed", true);
      assert.equal((await store.get("agent", saved.id)).intervalMinutes, 0);
      const runCount = (await store.list("run")).length;
      await enqueueScheduled(store, saved.id);
      assert.equal((await store.list("run")).length, runCount);
      // A deployment uses the same saved procedure and keeps its run limit.
      await pool.query(
        "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,12,'example',99,$2)",
        [owner, seal("test-access", `${owner}:12:github:access`)],
      );
      const originalFetch = globalThis.fetch;
      const event = {
        installation: { id: 12 },
        repository: { id: 34, full_name: "example/site" },
        deployment: { id: 56, environment: "Production" },
        deployment_status: { id: 78, state: "success" },
      };
      try {
        globalThis.fetch = async (input, init) =>
          String(input) === "https://api.github.com/repos/example/site"
            ? Response.json({ id: 34, full_name: "example/site" })
            : originalFetch(input, init);
        await saveDeploymentRule(store, {
          installationId: 12,
          repositoryId: 34,
          repositoryName: "example/site",
          agentId: saved.id,
          maxRunsPerDay: 1,
        });
        process.env.GITHUB_APP_WEBHOOK_SECRET = "regression-webhook-test";
        const raw = JSON.stringify(event);
        assert(
          verifyGithubWebhook(
            Buffer.from(raw),
            "sha256=" +
              createHmac("sha256", process.env.GITHUB_APP_WEBHOOK_SECRET)
                .update(raw)
                .digest("hex"),
          ),
        );
        await receiveGithubWebhook(
          new PostgresStore("__github__"),
          "deployment_status",
          event,
        );
        await receiveGithubWebhook(
          new PostgresStore("__github__"),
          "deployment_status",
          event,
        );
        const queued = (
          await pool.query(
            "SELECT e.run_id,e.result,e.reason FROM lux_deployment_events e JOIN lux_deployment_rules r ON r.id=e.rule_id WHERE r.owner=$1",
            [owner],
          )
        ).rows;
        assert.equal(queued.length, 1);
        assert.equal(queued[0].result, "queued", queued[0].reason);
        fixed = true;
        await execute(
          "passed",
          false,
          await store.get("run", queued[0].run_id),
        );
        await receiveGithubWebhook(
          new PostgresStore("__github__"),
          "deployment_status",
          { ...event, deployment: { ...event.deployment, id: 57 } },
        );
        const capped = (
          await pool.query(
            "SELECT e.result,e.reason FROM lux_deployment_events e JOIN lux_deployment_rules r ON r.id=e.rule_id WHERE r.owner=$1 AND e.deployment_id=57",
            [owner],
          )
        ).rows[0];
        assert.equal(capped.result, "skipped");
        assert.match(capped.reason, /Daily deployment run limit/);
      } finally {
        globalThis.fetch = originalFetch;
      }
      await mkdir("test-results", { recursive: true });
      await writeFile(
        container
          ? "test-results/regression-container.json"
          : "test-results/regression-hosted.json",
        JSON.stringify(
          {
            command: container
              ? "LUX_TEST_DATABASE_URL=<disposable PostgreSQL URL> LUX_REGRESSION_CONTAINER=1 LUX_WORKER_IMAGE=<immutable worker image ID> LUX_WORKER_SECCOMP=<profile path in Podman VM> node --test test/regression-hosted.test.ts"
              : "LUX_TEST_DATABASE_URL=<disposable PostgreSQL URL> node --test test/regression-hosted.test.ts",
            workerImage: process.env.LUX_WORKER_IMAGE,
            container,
            boundaries: [
              "Production REST",
              "MCP",
              "PostgreSQL",
              "S3 protocol fixture",
              "Worker RPC",
              "Real HTTP target",
            ],
            modelCalls: 0,
            receipts,
            bulkHydration,
          },
          null,
          2,
        ),
      );
    } finally {
      if (workers)
        for (const machine of await workers.list())
          await workers.destroy(
            machine,
            machine.config.metadata!.lux_run!,
            machine.config.metadata!.lux_attempt!,
          );
      if (workers && process.platform !== "linux")
        await podman([
          "network",
          "rm",
          `${process.env.LUX_LOCAL_INSTANCE}-workers`,
        ]);
      await runner.executor.close();
      await pool.query("DELETE FROM lux_webhooks WHERE owner=$1", [owner]);
      await pool.query("DELETE FROM lux_github_installations WHERE owner=$1", [
        owner,
      ]);
      await pool.query("DELETE FROM lux_jobs WHERE owner=$1", [owner]);
      await pool.query("DELETE FROM lux_reservations WHERE owner=$1", [owner]);
      await pool.query("DELETE FROM lux_records WHERE owner=$1", [owner]);
      await pool.query("DELETE FROM lux_customer_requests WHERE owner=$1", [
        owner,
      ]);
      await pool.query("DELETE FROM lux_limits WHERE owner=$1", [owner]);
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => target.close(() => r()));
      await new Promise<void>((r) => s3.close(() => r()));
      await pool.end();
    }
  },
);
