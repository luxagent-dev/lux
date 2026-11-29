// Explicit paid acceptance only. Use a disposable database and local MinIO;
// expose this synthetic target/control server through a temporary HTTPS tunnel.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { S3Client, CreateBucketCommand } from "@aws-sdk/client-s3";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { workerAPI } from "../src/worker-api.ts";
import { agentSchema, projectSchema, redact } from "../src/domain.ts";
import { reconcileVanillaRun } from "../src/vanilla.ts";
import { runCost } from "../src/costs.ts";
import { accountProvider } from "../src/account-openai.ts";
const provider = process.argv[2] || "anthropic";
assert(["anthropic", "google"].includes(provider));
const budgetCents = Number(process.env.LUX_LIVE_ALLOWANCE_CENTS);
assert(
  Number.isInteger(budgetCents) && budgetCents > 5 && budgetCents <= 100,
  "Authorize a bounded acceptance allocation, at most $1, with LUX_LIVE_ALLOWANCE_CENTS.",
);
assert.match(
  process.env.LUX_TEST_DATABASE_URL || "",
  /^postgresql:\/\/[^/]+\/lux_test_[a-z0-9_]+$/,
);
const origin = process.env.LUX_TEST_PUBLIC_ORIGIN!;
assert.match(origin, /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/);
Object.assign(process.env, {
  DATABASE_URL: process.env.LUX_TEST_DATABASE_URL,
  APP_ORIGIN: origin,
  LUX_RUNTIME: "hosted",
  LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  LUX_CSRF_SECRET: randomBytes(32).toString("hex"),
  CRON_SECRET: randomBytes(32).toString("hex"),
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "test",
  CLERK_SECRET_KEY: "test",
  CLERK_WEBHOOK_SIGNING_SECRET: "test",
  S3_BUCKET: "lux-provider-acceptance",
  AWS_REGION: "us-east-1",
  AWS_ACCESS_KEY_ID: "lux-test",
  AWS_SECRET_ACCESS_KEY: "lux-test-only",
  AWS_ENDPOINT_URL_S3: "http://127.0.0.1:45579",
  LUX_TEST_TRANSPORT: "1",
});
const pool = database();
const store = new PostgresStore(`clerk:user_provider_${randomUUID()}`, pool);
await migrate(pool);
try {
  await new S3Client({ region: "us-east-1", forcePathStyle: true }).send(
    new CreateBucketCommand({ Bucket: process.env.S3_BUCKET }),
  );
} catch (e) {
  if (
    !["BucketAlreadyOwnedByYou", "BucketAlreadyExists"].includes(
      (e as Error).name,
    )
  )
    throw e;
}
const server = createServer(async (req, res) => {
  try {
    if (req.url === "/target") {
      res
        .writeHead(200, { "content-type": "text/html" })
        .end(
          '<!doctype html><html><head><title>Counter test fixture</title></head><body><h1>Counter</h1><p>Click Increment to add one to the count.</p><p id="count">Count: 0</p><button onclick="document.querySelector("#count").textContent="Count: 0"">Increment</button></body></html>',
        );
      return;
    }
    if (req.url !== "/api/worker/native-browser") {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 5000000) throw new Error("Request too large");
      chunks.push(Buffer.from(c));
    }
    let response;
    try {
      response = await workerAPI(
        new Request(origin + req.url, {
          method: "POST",
          headers: {
            authorization: req.headers.authorization || "",
            "content-type": "application/json",
          },
          body: Buffer.concat(chunks),
        }),
        "native-browser",
      );
    } catch (e) {
      response = failure(e);
    }
    res
      .writeHead(response.status, Object.fromEntries(response.headers))
      .end(Buffer.from(await response.arrayBuffer()));
  } catch {
    res.writeHead(500).end();
  }
});
await new Promise<void>((resolve) =>
  server.listen(45580, "127.0.0.1", resolve),
);
const api = async (method: string, path: string, body?: unknown) =>
  hostedAPI(
    new Request(origin + "/api/v1" + path, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    store.owner,
    {
      id: "acceptance",
      owner: store.owner,
      scopes: ["read", "write", "credentials", "run", "cleanup"],
    },
  );
const receipt: Record<string, unknown> = {
  provider,
  budgetCents,
  startedAt: new Date().toISOString(),
  target: origin + "/target",
  syntheticTarget: true,
};
let runId: string | undefined;
try {
  const key = (
    provider === "google"
      ? process.env.GEMINI_API_KEY
      : process.env.ANTHROPIC_API_KEY
  )!;
  assert(key);
  assert.equal(
    (await api("PUT", `/account/provider-keys/${provider}`, { apiKey: key }))
      .status,
    200,
  );
  const project = await store.insert(
    "project",
    projectSchema.parse({ origin, name: "Managed provider acceptance" }),
  );
  const agent = await store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name: "Find the counter defect",
      model: provider === "google" ? "gemini-4-hydrogen" : "claude-sonnet-5-5",
      maxCostCents: budgetCents,
      maxMinutes: provider === "google" ? 3 : 1,
      maxActions: 12,
      maxFindings: 1,
      task: `Use the configured Lux browser to visit ${origin}/target. The page promises that Increment adds one. Click it once and inspect the count. Report the reproducible defect, save a screenshot, and finish immediately. Do not inspect any other page.`,
      systemPrompt:
        "This is a bounded acceptance test against a synthetic counter. Do not investigate unrelated issues or repeat setup. Execute the bootstrap without reading the configuration file.",
    }),
  );
  const start = await api("POST", `/agents/${agent.id}/runs`, {
    paymentMethod: "customer_key",
  });
  const started = await start.json();
  runId = started.id || started.run?.id;
  assert.equal(start.status, 201, JSON.stringify(started));
  assert(runId, JSON.stringify(started));
  receipt.runId = runId;
  const deadline = Date.now() + (provider === "google" ? 360000 : 300000);
  let last = "";
  while (Date.now() < deadline) {
    try {
      await reconcileVanillaRun(store, runId);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !["TimeoutError", "APIConnectionTimeoutError"].includes(error.name)
      )
        throw error;
      receipt.readTimeouts = Number(receipt.readTimeouts || 0) + 1;
    }
    const run = await store.get("run", runId);
    if (run.state !== last) {
      console.log(
        JSON.stringify({
          provider,
          state: run.state,
          sessionId: run.sessionId,
        }),
      );
      last = run.state;
    }
    if (
      ["completed", "stopped", "failed"].includes(run.state) ||
      (run.state === "blocked" && run.completedAt)
    )
      break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  const run = await store.get("run", runId);
  receipt.state = run.state;
  receipt.error = run.error;
  receipt.sessionId = run.sessionId;
  receipt.cost = await runCost(store, run);
  receipt.findings = await store.forRun("finding", runId);
  receipt.evidence = (await store.forRun("evidence", runId, false)).map(
    (e) => ({
      id: e.id,
      kind: e.kind,
      hasScreenshot:
        !!e.observation.hasScreenshot || !!e.observation.screenshot,
    }),
  );
  assert.equal(run.state, "completed", run.error);
  assert(
    (receipt.findings as unknown[]).length === 1,
    "A real observed fixture defect is required.",
  );
  assert(
    (
      await store.query(
        "SELECT 1 FROM lux_sessions WHERE owner=$1 AND run_id=$2 AND NOT closed",
        [store.owner, runId],
      )
    ).rowCount === 0,
  );
  receipt.passed = true;
} catch (e) {
  receipt.passed = false;
  receipt.error = redact(e instanceof Error ? e.message : String(e), [
    (provider === "google"
      ? process.env.GEMINI_API_KEY
      : process.env.ANTHROPIC_API_KEY) || "",
  ]);
  process.exitCode = 1;
} finally {
  if (runId) {
    let run = await store.get("run", runId);
    if (
      !["completed", "stopped", "failed"].includes(run.state) &&
      !run.completedAt
    ) {
      if (!["stopping", "cleaning"].includes(run.state))
        await store.update("run", runId, {
          state: "stopping",
          stopReason: "Acceptance allocation ended",
        });
      for (let i = 0; i < 20; i++) {
        try {
          await reconcileVanillaRun(store, runId);
        } catch {}
        run = await store.get("run", runId);
        if (["completed", "stopped", "failed"].includes(run.state)) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    receipt.cost = await runCost(store, await store.get("run", runId));
    receipt.state = (await store.get("run", runId)).state;
    receipt.findings = await store.forRun("finding", runId);
    receipt.evidence = (await store.forRun("evidence", runId, false)).map(
      (e) => ({
        id: e.id,
        kind: e.kind,
        hasScreenshot:
          !!e.observation.hasScreenshot || !!e.observation.screenshot,
      }),
    );
    const remaining = (
      await store.query(
        "SELECT session_id FROM lux_sessions WHERE owner=$1 AND run_id=$2 AND NOT closed",
        [store.owner, runId],
      )
    ).rows;
    receipt.cleanup = {
      state: (await store.get("run", runId)).state,
      remainingSessions: remaining.length,
      remainingResources: Number(
        (
          await store.query(
            "SELECT count(*) FROM lux_provider_resources WHERE owner=$1 AND run_id=$2 AND NOT closed",
            [store.owner, runId],
          )
        ).rows[0].count,
      ),
    };
    if (remaining.length) {
      const providerAPI = await accountProvider(
        store,
        true,
        await store.get("run", runId),
      );
      for (const row of remaining)
        await providerAPI.closeSession(row.session_id).catch(() => {});
    }
  }
  await mkdir(`test-results/live-${provider}`, { recursive: true });
  await writeFile(
    `test-results/live-${provider}/receipt.json`,
    JSON.stringify(receipt, null, 2),
  );
  console.log(
    JSON.stringify({
      provider,
      passed: receipt.passed,
      error: receipt.error,
      cleanup: receipt.cleanup,
    }),
  );
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
}
