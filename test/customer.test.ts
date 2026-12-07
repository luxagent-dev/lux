import { callCustomerTool, mcpOperations } from "../src/customer-mcp.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import {
  authenticateCustomer,
  createToken,
  requiredScope,
  tokenSchema,
} from "../src/customer-access.ts";
import { customerRequest } from "../src/customer-requests.ts";
import { hostedAPI, csrf } from "../src/hosted-api.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { enqueue } from "../src/hosted-runs.ts";
import { cleanupTest, testReport } from "../src/customer-lifecycle.ts";
import { customerGuide } from "../src/customer-guide.ts";
import { dispatch } from "../src/dispatch.ts";
import { seal } from "../src/secrets.ts";
import { migrate } from "../scripts/migrate.ts";
import { checkLastUsed } from "./last-used-fixture.ts";

test("customer token validation and every published operation's permission", () => {
  for (const operation of customerGuide.operations) {
    assert.equal(operation.length, 4);
    const [method, path, scope] = operation;
    assert.equal(requiredScope(method!, path!), scope);
  }
  assert(
    mcpOperations.some(
      (operation) =>
        operation.method === "GET" &&
        operation.path === "/findings/{id}/github-issue",
    ),
  );
  for (const input of [
    { name: "a", scopes: ["platform_admin"], expiresInDays: 1 },
    { name: "a", scopes: [], expiresInDays: 1 },
    { name: "a", scopes: ["read"], expiresInDays: 91 },
  ])
    assert(!tokenSchema.safeParse(input).success);
});

test(
  "customer access, retries, limits, durable records, and cleanup",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `customer_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolatedURL = new URL(url);
    isolatedURL.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolatedURL.toString();
    process.env.APP_ORIGIN = "https://lux.test";
    process.env.LUX_CSRF_SECRET = "customer-test-secret";
    for (const name of [
      "OPENAI_API_KEY",
      "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
      "CLERK_SECRET_KEY",
      "CLERK_WEBHOOK_SIGNING_SECRET",
      "CRON_SECRET",
      "FLY_APP",
      "FLY_API_TOKEN",
      "FLY_IMAGE",
      "S3_BUCKET",
      "AWS_REGION",
    ])
      process.env[name] = "local-test";
    process.env.LUX_ENCRYPTION_KEY = Buffer.alloc(32, 1).toString("base64");
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        assert.equal(
          request.method,
          "GET",
          "The customer fixture must not create paid resources",
        );
        const target = new URL(request.url);
        assert.equal(target.hostname, "api.openai.com");
        assert.match(target.pathname, /^\/v1\/models\//);
        return Response.json({
          id: target.pathname.split("/").at(-1),
          object: "model",
          created: 1,
          owned_by: "test",
        });
      },
    );
    const pool = database();
    await migrate(pool);
    const owner = `clerk:customer_${randomUUID()}`,
      other = `clerk:other_${randomUUID()}`;
    const store = new PostgresStore(owner);
    await store.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [owner, seal("sk-test-customer-openai", `${owner}:openai`)],
    );
    const session = (path: string, method = "GET", body?: unknown) =>
      hostedAPI(
        new Request(`https://lux.test/api${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            origin: "https://lux.test",
            "x-lux-csrf": csrf(owner),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        owner,
      );
    try {
      const created = await createToken(store, {
        name: "Customer tests",
        scopes: ["read", "write", "run", "credentials", "cleanup"],
        expiresInDays: 1,
      });
      assert.match(created.token, /^lux_[A-Za-z0-9_-]{43}$/);
      const access = await authenticateCustomer(
        new Request("https://lux.test/api/v1", {
          headers: { authorization: `Bearer ${created.token}` },
        }),
      );
      assert.equal(access.owner, owner);
      const rows = (
        await pool.query("SELECT * FROM lux_customer_tokens WHERE id=$1", [
          created.id,
        ])
      ).rows;
      assert(!JSON.stringify(rows).includes(created.token));
      const listed = await (await session("/tokens")).text();
      assert(!listed.includes(created.token));
      assert(!listed.includes("token_hash"));
      const api = async (
        path: string,
        method = "GET",
        body?: unknown,
        key = randomUUID(),
        permissions = access.scopes,
        extraHeaders: Record<string, string> = {},
      ) => {
        const request = new Request(`https://lux.test/api/v1${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            "idempotency-key": key,
            ...extraHeaders,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return customerRequest(
          request,
          { ...access, scopes: permissions },
          (bufferedRequest, s) =>
            hostedAPI(
              bufferedRequest,
              owner,
              { ...access, scopes: permissions },
              s,
            ),
        );
      };
      await assert.rejects(
        hostedAPI(
          new Request("https://lux.test/api/v1/projects", { method: "POST" }),
          owner,
          { ...access, scopes: ["read"] },
        ),
        /does not permit/,
      );
      await assert.rejects(
        hostedAPI(
          new Request(`https://lux.test/api/v1/tokens/${randomUUID()}`, {
            method: "DELETE",
          }),
          owner,
          { ...access, scopes: ["read", "write"] },
        ),
        /does not permit/,
      );
      await assert.rejects(
        hostedAPI(
          new Request("https://lux.test/api/projects", { method: "POST" }),
          owner,
        ),
        /Cross-origin/,
      );
      const testKey = randomUUID();
      const input = {
        name: "Customer journey",
        project: projectSchema.parse({
          name: "Disposable target",
          origin: "https://target.example.test",
        }),
      };
      const requestTest = () => api("/tests", "POST", input, testKey);
      const simultaneous = await Promise.all([requestTest(), requestTest()]);
      const first = await simultaneous[0].json();
      assert.equal((await simultaneous[1].json()).id, first.id);
      assert.equal((await store.list("project")).length, 1);
      const retry = await requestTest();
      assert.equal(retry.headers.get("Idempotency-Replayed"), "true");
      assert.equal((await retry.json()).id, first.id);
      await assert.rejects(
        api("/tests", "POST", { ...input, name: "Changed" }, testKey),
        /different request/,
      );
      await assert.rejects(
        testReport(new PostgresStore(other), first.id),
        /not found/,
      );
      await assert.rejects(api("/tests", "POST", input), /current test/);
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          mode: "first",
          projectId: first.project.id,
          name: "Test agent",
          task: "Verify the response",
          maxMinutes: 10,
          maxActions: 40,
          intervalMinutes: 0,
        }),
      );
      const settingsRead = await api(`/agents/${agent.id}`);
      const etag = settingsRead.headers.get("etag");
      assert.match(etag!, /^"[a-f0-9]{12}"$/);
      const reviewed = agentSchema.parse({
        ...agent,
        task: "Reviewed assignment",
      });
      const editKey = randomUUID();
      const edit = () =>
        api(`/agents/${agent.id}`, "PUT", reviewed, editKey, access.scopes, {
          "if-match": etag!,
        });
      assert.equal((await edit()).status, 200);
      assert.equal((await edit()).headers.get("Idempotency-Replayed"), "true");
      await assert.rejects(
        api(
          `/agents/${agent.id}`,
          "PUT",
          agentSchema.parse(agent),
          randomUUID(),
          access.scopes,
          { "if-match": etag! },
        ),
        /changed/,
      );
      assert.equal(
        (await store.get("agent", agent.id)).task,
        "Reviewed assignment",
      );
      await store.update("agent", agent.id, { maxActions: 41 });
      await assert.rejects(
        api("/agents", "POST", {
          ...agentSchema.parse(agent),
          intervalMinutes: 1,
        }),
        /40 actions/,
      );
      await assert.rejects(enqueue(store, agent.id), /40 actions/);
      await store.update("agent", agent.id, { maxActions: 40 });
      const runKey = randomUUID();
      const run = await (
        await api(`/agents/${agent.id}/runs`, "POST", undefined, runKey)
      ).json();
      assert.equal(
        (
          await (
            await api(`/agents/${agent.id}/runs`, "POST", undefined, runKey)
          ).json()
        ).id,
        run.id,
      );
      assert.equal((await store.list("run")).length, 1);
      await store.update("run", run.id, { state: "running" });
      const controlKey = randomUUID();
      const controlPath = `/runs/${run.id}/control`;
      await api(
        controlPath,
        "POST",
        { command: "message", message: "Check the exact response." },
        controlKey,
      );
      const controlRetry = await api(
        controlPath,
        "POST",
        { command: "message", message: "Check the exact response." },
        controlKey,
      );
      assert.equal(controlRetry.headers.get("Idempotency-Replayed"), "true");
      assert.equal(
        (
          await store.query(
            "SELECT * FROM lux_commands WHERE owner=$1 AND command='message'",
            [owner],
          )
        ).rowCount,
        1,
      );
      await assert.rejects(
        api(controlPath, "POST", { command: "stop" }, controlKey),
        /different request/,
      );

      await assert.rejects(api(`/agents/${agent.id}`, "DELETE"), /cleanup/);
      let report = await cleanupTest(store, first.id);
      assert.equal(report.cleanupComplete, false);
      assert.equal((await store.get("run", run.id)).state, "stopping");
      await cleanupTest(store, first.id);
      assert.equal(
        (
          await store.query(
            "SELECT * FROM lux_commands WHERE owner=$1 AND command='stop'",
            [owner],
          )
        ).rowCount,
        0,
      );
      await store.query(
        "UPDATE lux_jobs SET state='retired',token_hash='' WHERE owner=$1 AND run_id=$2",
        [owner, run.id],
      );
      await store.update("run", run.id, { state: "stopped" });
      const resource = await store.insert("resource", {
        runId: run.id,
        label: "Disposable deployment",
        method: "DELETE",
        url: "https://target.example.test/deployments/test",
        verifyUrl: "https://target.example.test/deployments/test",
        absentStatus: 404,
        identity: "customer",
        contextId: "test-context",
        phase: "explore",
        state: "pending",
      });
      assert.equal((await cleanupTest(store, first.id)).cleanupComplete, false);
      await assert.rejects(api(`/agents/${agent.id}`, "DELETE"), /cleanup/);
      await store.update("resource", resource.id, { state: "complete" });
      await store.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner,closed) VALUES($1,$2,$3,false)",
        ["local-session", run.id, owner],
      );
      assert.equal((await cleanupTest(store, first.id)).cleanupComplete, false);
      await assert.rejects(api(`/agents/${agent.id}`, "DELETE"), /cleanup/);
      await store.query("UPDATE lux_sessions SET closed=true WHERE owner=$1", [
        owner,
      ]);
      report = await cleanupTest(store, first.id);
      assert.equal(report.cleanupComplete, true);
      await assert.rejects(enqueue(store, agent.id), /closed or expired/);
      await api(`/agents/${agent.id}`, "DELETE");
      await api(`/projects/${first.project.id}`, "DELETE");
      assert.equal((await testReport(store, first.id)).runs[0]!.run.id, run.id);
      const expired = await (await api("/tests", "POST", input)).json();
      await store.query(
        "UPDATE lux_tests SET expires_at=now()-interval '1 second' WHERE owner=$1 AND id=$2",
        [owner, expired.id],
      );
      // Saved request receipts let a lost response be retried safely. The
      // scheduled sweep removes receipts after 30 days and keeps newer ones.
      const staleKey = randomUUID(),
        freshKey = randomUUID();
      const receiptProject = (origin: string) => ({ ...input.project, origin });
      await api(
        "/projects",
        "POST",
        receiptProject("https://stale-receipt.test"),
        staleKey,
      );
      const freshProject = receiptProject("https://fresh-receipt.test");
      const fresh = await api("/projects", "POST", freshProject, freshKey);
      await store.query(
        "UPDATE lux_customer_requests SET created_at=now()-interval '31 days' WHERE owner=$1 AND request_key=$2",
        [owner, staleKey],
      );
      await dispatch();
      const receipts = (
        await store.query(
          "SELECT request_key FROM lux_customer_requests WHERE owner=$1 AND request_key=ANY($2)",
          [owner, [staleKey, freshKey]],
        )
      ).rows.map((row) => row.request_key);
      assert.deepEqual(receipts, [freshKey]);
      const retried = await api("/projects", "POST", freshProject, freshKey);
      assert.equal(retried.headers.get("Idempotency-Replayed"), "true");
      assert.equal((await retried.json()).id, (await fresh.json()).id);
      assert.equal((await testReport(store, expired.id)).cleanupComplete, true);
      const isolated = await new PostgresStore(other).insert(
        "project",
        input.project,
      );
      await assert.rejects(
        api(`/projects/${isolated.id}`, "DELETE"),
        /not found/,
      );
      await api("/account", "PUT", { concurrentRuns: 1, monthlyMinutes: 20 });
      const scheduledProject = await store.insert("project", input.project);
      const scheduledInput = agentSchema.parse({
        mode: "first",
        projectId: scheduledProject.id,
        name: "Scheduled permission check",
        task: "Check login",
        intervalMinutes: 5,
      });
      await assert.rejects(
        api("/agents", "POST", scheduledInput, randomUUID(), ["write"]),
        /run permission/,
      );
      await assert.rejects(
        api(
          "/agents",
          "POST",
          {
            ...scheduledInput,
            intervalMinutes: 0,
            cronExpression: "0 * * * * x4",
          },
          randomUUID(),
          ["write"],
        ),
        /run permission/,
      );
      const scheduleKey = randomUUID();
      const scheduled = await (
        await api("/agents", "POST", scheduledInput, scheduleKey, [
          "write",
          "run",
        ])
      ).json();
      const cron = await (
        await api(
          "/agents",
          "POST",
          {
            ...scheduledInput,
            name: "Finite cron permission check",
            intervalMinutes: 0,
            cronExpression: "0 * * * * x4",
          },
          randomUUID(),
          ["write", "run"],
        )
      ).json();
      assert.equal(cron.cronExpression, "0 * * * * x4");
      assert(cron.nextRunAt > Date.now());
      await assert.rejects(
        api(
          "/agents",
          "POST",
          {
            ...scheduledInput,
            name: "Expired cron",
            intervalMinutes: 0,
            cronExpression: "0 * * * *",
            scheduleEndAt: "2020-01-01T00:00:00Z",
          },
          randomUUID(),
          ["write", "run"],
        ),
        /no future run/,
      );
      await api(`/agents/${cron.id}`, "DELETE", undefined, randomUUID(), [
        "cleanup",
      ]);
      await assert.rejects(
        api("/agents", "POST", scheduledInput, scheduleKey, ["write"]),
        /run permission/,
      );
      await assert.rejects(
        api(
          `/agents/${scheduled.id}`,
          "PUT",
          { ...scheduledInput, task: "Changed task" },
          randomUUID(),
          ["write"],
        ),
        /run permission/,
      );
      await assert.rejects(
        api(
          `/agents/${scheduled.id}`,
          "PUT",
          { ...scheduledInput, intervalMinutes: 0 },
          randomUUID(),
          ["write"],
        ),
        /run permission/,
      );
      await api(
        `/agents/${scheduled.id}`,
        "PUT",
        { ...scheduledInput, intervalMinutes: 0 },
        randomUUID(),
        ["write", "run"],
      );
      await api(
        `/agents/${scheduled.id}`,
        "PUT",
        { ...scheduledInput, intervalMinutes: 0, task: "Manual assignment" },
        randomUUID(),
        ["write"],
      );
      await api(`/agents/${scheduled.id}`, "DELETE", undefined, randomUUID(), [
        "cleanup",
      ]);
      await api("/account", "PUT", { concurrentRuns: 2, monthlyMinutes: 300 });
      await assert.rejects(
        api("/account", "PUT", { concurrentRuns: 2, monthlyMinutes: 1451 }),
        /exceed your account allowance/,
      );
      // Launch transitions: absent -> queued atomically; rejected -> absent;
      // the same key -> the same queued run, never a second reservation.
      const copySource = await (
        await api("/setup", "POST", {
          project: { origin: "https://copy.example.test" },
          agent: {
            name: "Copy source",
            task: "Keep this task",
            model: "gpt-6-luna",
          },
        })
      ).json();
      const patched = await (
        await api(`/agents/${copySource.agent.id}`, "PATCH", {
          maxCostCents: 30,
        })
      ).json();
      assert.equal(patched.task, "Keep this task");
      assert.equal(patched.model, "gpt-6-luna");
      assert.deepEqual(patched.rules, copySource.agent.rules);
      const patchTool = await callCustomerTool(
        "lux_patch_agents_by_id",
        {
          id: patched.id,
          body: { systemPrompt: "Use normal accounts." },
          idempotencyKey: randomUUID(),
        },
        access,
      );
      assert(!patchTool.isError, JSON.stringify(patchTool));
      assert.equal(
        (await store.get("agent", patched.id)).systemPrompt,
        "Use normal accounts.",
      );
      await assert.rejects(
        api(
          `/agents/${patched.id}`,
          "PATCH",
          { intervalMinutes: 15 },
          randomUUID(),
          ["write"],
        ),
        /run permission/,
      );
      const copyKey = randomUUID();
      const copy = await (
        await api(
          `/agents/${copySource.agent.id}/copy`,
          "POST",
          { name: "Copied agent" },
          copyKey,
        )
      ).json();
      assert.equal(copy.task, patched.task);
      assert.equal(copy.maxCostCents, 30);
      assert.equal(copy.intervalMinutes, 0);
      assert.equal(copy.model, "gpt-6-luna");
      assert.equal(
        (
          await (
            await api(
              `/agents/${copySource.agent.id}/copy`,
              "POST",
              { name: "Copied agent" },
              copyKey,
            )
          ).json()
        ).id,
        copy.id,
      );
      await api(`/agents/${copy.id}`, "DELETE");
      const copyCount = (await store.list("agent")).length;
      await assert.rejects(
        api(
          `/agents/${copySource.agent.id}/copy`,
          "POST",
          { start: true },
          randomUUID(),
          ["write"],
        ),
        /run permission/,
      );
      await assert.rejects(
        api(`/agents/${copySource.agent.id}/copy`, "POST", {
          start: true,
          execution: "local_worker",
        }),
        /local|Podman/i,
      );
      assert.equal((await store.list("agent")).length, copyCount);
      const copyRunKey = randomUUID();
      const copyRun = await (
        await api(
          `/agents/${copySource.agent.id}/copy`,
          "POST",
          { name: "Copy and run", start: true },
          copyRunKey,
        )
      ).json();
      assert.equal(copyRun.run.agentId, copyRun.agent.id);
      assert.deepEqual(
        copyRun.run.snapshot.agent.rules,
        copySource.agent.rules,
      );
      assert.equal(
        (
          await (
            await api(
              `/agents/${copySource.agent.id}/copy`,
              "POST",
              { name: "Copy and run", start: true },
              copyRunKey,
            )
          ).json()
        ).run.id,
        copyRun.run.id,
      );
      await api("/account/launch-defaults", "PUT", {
        model: "gpt-6-luna",
        maxCostCents: 25,
        maxMinutes: 1,
      });
      assert.equal(
        (await (await api("/account/launch-defaults")).json()).model,
        "gpt-6-luna",
      );
      await assert.rejects(
        api("/account/launch-defaults", "PUT", { maxCostCents: 0 }),
        /greater|small|>=|least/i,
      );
      await assert.rejects(
        api("/setup", "POST", {
          project: { origin: "https://invalid-launch.example.test" },
          agent: { budget: 1 },
          start: true,
        }),
        /unrecognized/i,
      );
      const beforeLaunch = (await store.list("agent")).length;
      const launchInput = {
        project: { origin: "https://launch.example.test" },
        agent: { name: "One action" },
        start: true,
        reuseProject: true,
      };
      await assert.rejects(
        api("/setup", "POST", launchInput, randomUUID(), ["write"]),
        /run permission/,
      );
      assert.equal((await store.list("agent")).length, beforeLaunch);
      const launchKey = randomUUID();
      const launched = await (
        await api("/setup", "POST", launchInput, launchKey)
      ).json();
      assert.equal(launched.run.snapshot.agent.model, "gpt-6-luna");
      assert.equal(launched.run.state, "queued");
      assert.equal(launched.run.snapshot.agent.maxCostCents, 25);
      const replay = await api("/setup", "POST", launchInput, launchKey);
      assert.equal(replay.headers.get("Idempotency-Replayed"), "true");
      assert.equal((await replay.json()).run.id, launched.run.id);
      await assert.rejects(
        api("/setup", "POST", launchInput, launchKey, ["write"]),
        /run permission/,
      );
      const rejectedOrigin = "https://rejected-launch.example.test";
      await assert.rejects(
        api("/setup", "POST", {
          ...launchInput,
          project: { origin: rejectedOrigin },
          agent: { ...launchInput.agent, execution: "local_worker" },
        }),
        /local|Podman/i,
      );
      assert(
        !(await store.list("project")).some((p) => p.origin === rejectedOrigin),
      );
      assert.equal((await store.list("agent")).length, beforeLaunch + 1);
      // The saved default model applies to every new agent that omits a model.
      const defaultAgent = async (body: Record<string, unknown> = {}) =>
        (
          await (
            await api("/agents", "POST", {
              projectId: launched.project.id,
              name: "Default model",
              ...body,
            })
          ).json()
        ).model;
      assert.equal(await defaultAgent(), "gpt-6-luna");
      assert.equal(
        await defaultAgent({ model: "gpt-6.1-terra" }),
        "gpt-6.1-terra",
      );
      assert.equal(
        (
          await (
            await api("/setup", "POST", {
              project: { origin: "https://launch.example.test" },
              agent: { name: "Saved only" },
              reuseProject: true,
            })
          ).json()
        ).agent.model,
        "gpt-6-luna",
      );
      await api("/account/launch-defaults", "PUT", {
        model: "claude-sonnet-5-5",
      });
      assert.equal(await defaultAgent(), "claude-sonnet-5-5");
      await api("/account/launch-defaults", "PUT", {});
      assert.equal(await defaultAgent(), undefined);
      const polling = await createToken(store, {
        name: "Polling",
        scopes: ["read"],
        expiresInDays: 1,
      });
      await checkLastUsed(pool, "lux_customer_tokens", polling.id, () =>
        authenticateCustomer(
          new Request("https://lux.test", {
            headers: { authorization: `Bearer ${polling.token}` },
          }),
        ),
      );
      await session(`/tokens/${created.id}`, "DELETE");
      await assert.rejects(
        authenticateCustomer(
          new Request("https://lux.test", {
            headers: { authorization: `Bearer ${created.token}` },
          }),
        ),
        /invalid, expired, or revoked/,
      );
      const expiring = await createToken(store, {
        name: "Expired",
        scopes: ["read"],
        expiresInDays: 1,
      });
      await pool.query(
        "UPDATE lux_customer_tokens SET expires_at=now()-interval '1 second' WHERE id=$1",
        [expiring.id],
      );
      await assert.rejects(
        authenticateCustomer(
          new Request("https://lux.test", {
            headers: { authorization: `Bearer ${expiring.token}` },
          }),
        ),
        /expired/,
      );
    } finally {
      for (const table of [
        "lux_customer_requests",
        "lux_customer_tokens",
        "lux_tests",
        "lux_commands",
        "lux_jobs",
        "lux_usage",
        "lux_limits",
        "lux_records",
      ])
        await pool.query(`DELETE FROM ${table} WHERE owner=ANY($1::text[])`, [
          [owner, other],
        ]);
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);

test("an oversized request is rejected without waiting for an unread body copy", async () => {
  let cancelled = false;
  const request = new Request("https://lux.test/api/v1/projects", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
    },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(128001));
      },
      cancel() {
        cancelled = true;
      },
    }),
    duplex: "half",
  } as RequestInit);
  const result = customerRequest(
    request,
    { id: "test", owner: "clerk:test", scopes: ["write"] },
    async () => {
      throw new Error("Must not execute");
    },
  ).then(
    () => "accepted",
    (error) => error.message,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      result,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve("timed out"), 500);
      }),
    ]);
    assert.equal(outcome, "Request body too large.");
    assert.equal(cancelled, true);
  } finally {
    clearTimeout(timer);
    if (!request.body?.locked) await request.body?.cancel();
    await result;
  }
});

test("PUT /api/agents/{id} clears omitted optional fields", async () => {
  const { randomBytes } = await import("node:crypto");
  const { performanceDatabase } = await import("./performance-database.ts");
  const previousDb = process.env.DATABASE_URL;
  const previousCsrf = process.env.LUX_CSRF_SECRET;
  const previousOrigin = process.env.APP_ORIGIN;
  const db = await performanceDatabase();
  try {
    process.env.DATABASE_URL = db.url;
    process.env.LUX_CSRF_SECRET = randomBytes(32).toString("hex");
    process.env.APP_ORIGIN = "https://lux.example.test";
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, db.pool);
    const token = csrf(owner);
    const send = (path: string, method: string, body?: unknown) =>
      hostedAPI(
        new Request(`https://lux.example.test${path}`, {
          method,
          headers: {
            origin: "https://lux.example.test",
            "x-lux-csrf": token,
            ...(body !== undefined
              ? { "content-type": "application/json" }
              : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
        owner,
        undefined,
        store,
      );

    const project = (await (
      await send("/api/projects", "POST", {
        name: "Optional Fields",
        origin: "https://optional-fields.example.test",
      })
    ).json()) as { id: string };
    const created = (await (
      await send("/api/agents", "POST", {
        projectId: project.id,
        name: "Full agent",
        systemPrompt: "Old custom prompt",
        verificationMaxMinutes: 15,
        additionalOrigins: ["https://api.optional-fields.example.test"],
        model: "gpt-6.2-sol",
        execution: "openai_hosted",
      })
    ).json()) as { id: string };

    const putRes = await send(`/api/agents/${created.id}`, "PUT", {
      projectId: project.id,
      name: "Minimal agent",
    });
    assert.equal(putRes.status, 200);
    const updated = (await putRes.json()) as Record<string, unknown>;
    assert.equal(updated.name, "Minimal agent");
    assert.equal(updated.systemPrompt, undefined);
    assert.equal(updated.verificationMaxMinutes, 15);
    assert.equal(updated.additionalOrigins, undefined);
    assert.equal(updated.model, undefined);
    assert.equal(updated.execution, undefined);
  } finally {
    if (previousDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDb;
    if (previousCsrf === undefined) delete process.env.LUX_CSRF_SECRET;
    else process.env.LUX_CSRF_SECRET = previousCsrf;
    if (previousOrigin === undefined) delete process.env.APP_ORIGIN;
    else process.env.APP_ORIGIN = previousOrigin;
    await db.close();
  }
});

test("conditional PATCH /api/agents/{id} with If-Match succeeds when changing projectId", async () => {
  const { randomBytes } = await import("node:crypto");
  const { performanceDatabase } = await import("./performance-database.ts");
  const previousDb = process.env.DATABASE_URL;
  const previousCsrf = process.env.LUX_CSRF_SECRET;
  const previousOrigin = process.env.APP_ORIGIN;
  const db = await performanceDatabase();
  try {
    process.env.DATABASE_URL = db.url;
    process.env.LUX_CSRF_SECRET = randomBytes(32).toString("hex");
    process.env.APP_ORIGIN = "https://lux.example.test";
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, db.pool);
    const token = csrf(owner);
    const send = (
      path: string,
      method: string,
      body?: unknown,
      extraHeaders: Record<string, string> = {},
    ) =>
      hostedAPI(
        new Request(`https://lux.example.test${path}`, {
          method,
          headers: {
            origin: "https://lux.example.test",
            "x-lux-csrf": token,
            ...(body !== undefined
              ? { "content-type": "application/json" }
              : {}),
            ...extraHeaders,
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
        owner,
        undefined,
        store,
      );

    const projectA = (await (
      await send("/api/projects", "POST", {
        name: "Origin A",
        origin: "https://move-a.example.test",
      })
    ).json()) as { id: string };
    const projectB = (await (
      await send("/api/projects", "POST", {
        name: "Origin B",
        origin: "https://move-b.example.test",
      })
    ).json()) as { id: string };
    const created = (await (
      await send("/api/agents", "POST", {
        projectId: projectA.id,
        name: "Movable agent",
      })
    ).json()) as { id: string };

    const getRes = await send(`/api/agents/${created.id}`, "GET");
    assert.equal(getRes.status, 200);
    const etag = getRes.headers.get("etag");
    assert(etag);

    const moveRes = await send(
      `/api/agents/${created.id}`,
      "PATCH",
      { projectId: projectB.id },
      { "if-match": etag },
    );
    assert.equal(moveRes.status, 200);
    const moved = (await moveRes.json()) as { projectId: string };
    assert.equal(moved.projectId, projectB.id);

    // Reusing the old ETag after moving must now fail with 412.
    await assert.rejects(
      () =>
        send(
          `/api/agents/${created.id}`,
          "PATCH",
          { name: "Stale rename" },
          { "if-match": etag },
        ),
      { status: 412 },
    );
  } finally {
    if (previousDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDb;
    if (previousCsrf === undefined) delete process.env.LUX_CSRF_SECRET;
    else process.env.LUX_CSRF_SECRET = previousCsrf;
    if (previousOrigin === undefined) delete process.env.APP_ORIGIN;
    else process.env.APP_ORIGIN = previousOrigin;
    await db.close();
  }
});
