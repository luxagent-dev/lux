import { historicalWorker } from "./historical-worker.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { APIError } from "openai";
import { database, PostgresStore } from "../src/postgres.ts";
import {
  accountProvider,
  saveOpenAIKey,
  deleteOpenAIKey,
  openaiKeyStatus,
  providerError,
  requestAccountDeletion,
} from "../src/account-openai.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { enqueue as nativeEnqueue } from "../src/hosted-runs.ts";
import { workerAPI } from "../src/worker-api.ts";
import { dispatch } from "../src/dispatch.ts";
import { Fly } from "../src/fly.ts";
import { seal, unseal } from "../src/secrets.ts";
import { agentSchema, projectSchema, MODEL } from "../src/domain.ts";
import type { Run } from "../src/domain.ts";
import { AgentsAPI } from "../src/provider.ts";
import { migrate } from "../scripts/migrate.ts";
import { WORKER_PROTOCOL } from "../src/worker-protocol.ts";

test("OpenAI errors never return provider messages or key values", async () => {
  for (const [status, code, expected] of [
    [401, "invalid_api_key", "openai_key_invalid"],
    [404, "model_not_found", "openai_model_unavailable"],
    [429, "insufficient_quota", "openai_quota_reached"],
    [429, "rate_limit_exceeded", "openai_rate_limited"],
    [500, "server_error", "openai_provider_unavailable"],
  ] as const) {
    const error = APIError.generate(
      status,
      { error: { message: "private-full-key", code } },
      undefined,
      new Headers(),
    );
    const body = await failure(providerError(error)).json();
    assert.equal(body.code, expected);
    assert(!JSON.stringify(body).includes("private-full-key"));
  }
});

test("prepaid access uses the Lux OpenAI key", async () => {
  const mode = process.env.LUX_BILLING_MODE;
  const key = process.env.OPENAI_API_KEY;
  try {
    process.env.LUX_BILLING_MODE = "prepaid";
    process.env.OPENAI_API_KEY = "sk-platform-test";
    const store = { owner: "clerk:test" } as PostgresStore;
    assert.equal(
      (
        await accountProvider(store, true, {
          billing: { mode: "prepaid" },
        } as any)
      ).client.apiKey,
      "sk-platform-test",
    );
    assert.equal((await openaiKeyStatus(store, "prepaid")).configured, true);
    delete process.env.OPENAI_API_KEY;
    await assert.rejects(
      () =>
        accountProvider(store, true, { billing: { mode: "prepaid" } } as any),
      { status: 503 },
    );
  } finally {
    if (mode === undefined) delete process.env.LUX_BILLING_MODE;
    else process.env.LUX_BILLING_MODE = mode;
    if (key === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = key;
  }
});

test("active runs keep their original OpenAI payer after a mode switch", async () => {
  const previousMode = process.env.LUX_BILLING_MODE;
  const previousKey = process.env.OPENAI_API_KEY;
  const previousEncryption = process.env.LUX_ENCRYPTION_KEY;
  try {
    process.env.OPENAI_API_KEY = "sk-lux-test";
    process.env.LUX_ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64");
    const store = {
      owner: "clerk:test",
      query: async () => ({
        rows: [
          {
            value: seal("sk-customer-test", "clerk:test:openai"),
            validated: true,
          },
        ],
      }),
    } as unknown as PostgresStore;
    process.env.LUX_BILLING_MODE = "prepaid";
    assert.equal(
      (
        await accountProvider(store, false, {
          billing: { mode: "customer_key" },
        } as Run)
      ).client.apiKey,
      "sk-customer-test",
    );
    delete process.env.LUX_BILLING_MODE;
    assert.equal(
      (
        await accountProvider(store, false, {
          billing: { mode: "prepaid" },
        } as Run)
      ).client.apiKey,
      "sk-lux-test",
    );
  } finally {
    if (previousMode === undefined) delete process.env.LUX_BILLING_MODE;
    else process.env.LUX_BILLING_MODE = previousMode;
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
    if (previousEncryption === undefined) delete process.env.LUX_ENCRYPTION_KEY;
    else process.env.LUX_ENCRYPTION_KEY = previousEncryption;
  }
});

test(
  "account keys isolate admission, worker calls, rotation and deletion",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const traceBucket = process.env.S3_BUCKET;
    const traceRegion = process.env.AWS_REGION;
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `keys_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    process.env.LUX_ENCRYPTION_KEY = Buffer.alloc(32, 2).toString("base64");
    process.env.OPENAI_API_KEY = "sk-platform-must-never-be-used";
    process.env.OPENAI_BASE_URL = "https://wrong.example.test";
    for (const name of [
      "APP_ORIGIN",
      "LUX_CSRF_SECRET",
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
      process.env[name] = "test";
    process.env.APP_ORIGIN = "https://lux.test";
    process.env.S3_BUCKET = traceBucket || "lux-evidence";
    process.env.AWS_REGION = traceRegion || "us-east-1";
    const pool = database();
    await migrate(pool);
    const alice = new PostgresStore("clerk:alice"),
      bob = new PostgresStore("clerk:bob");
    const keys = new Map([
      [alice.owner, "sk-test-alice-openai"],
      [bob.owner, "sk-test-bob-openai"],
    ]);
    const sent: string[] = [];
    let rejectKey = false;
    const originalFetch = globalThis.fetch;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        assert.equal(new URL(request.url).origin, "https://api.openai.com");
        const key = request.headers.get("authorization")!;
        assert(!key.includes("platform"));
        sent.push(key);
        if (rejectKey || key.includes("invalid"))
          return Response.json(
            { error: { message: `Rejected ${key}`, code: "invalid_api_key" } },
            { status: 401 },
          );
        if (/\/(items|turns)(?:\?|$)/.test(request.url))
          return Response.json({ data: [], has_more: false });
        if (request.url.endsWith(`/models/${MODEL}`))
          return Response.json({
            id: MODEL,
            object: "model",
            created: 0,
            owned_by: "test",
          });
        return Response.json({
          id: "test-session",
          status: "idle",
          agent: { model: MODEL },
        });
      },
    );
    try {
      assert.equal(new AgentsAPI().client.apiKey, "missing");
      const project = await alice.insert(
        "project",
        projectSchema.parse({ name: "Test", origin: "https://target.test" }),
      );
      const agent = await alice.insert(
        "agent",
        agentSchema.parse({
          mode: "first",
          projectId: project.id,
          name: "Test",
          task: "Test login",
          rules: [{ path: "/login", methods: ["GET"] }],
        }),
      );
      await assert.rejects(() => enqueue(alice, agent.id), {
        code: "openai_key_required",
      });
      assert.equal((await pool.query("SELECT 1 FROM lux_usage")).rowCount, 0);
      assert.equal((await pool.query("SELECT 1 FROM lux_jobs")).rowCount, 0);
      await assert.rejects(
        () => saveOpenAIKey(alice, { apiKey: "sk-invalid-key" }),
        { code: "openai_key_invalid" },
      );
      assert.equal((await openaiKeyStatus(alice)).configured, false);
      const route = (
        owner: string,
        method: string,
        scopes: string[],
        body?: unknown,
      ) =>
        hostedAPI(
          new Request("https://lux.test/api/v1/account/openai-key", {
            method,
            headers: { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
          owner,
          { id: "test", owner, scopes },
        );
      await assert.rejects(
        () =>
          route(alice.owner, "PUT", ["write"], {
            apiKey: keys.get(alice.owner),
          }),
        /permit/,
      );
      for (const store of [alice, bob]) {
        const response = await route(store.owner, "PUT", ["credentials"], {
          apiKey: keys.get(store.owner),
        });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).validated, true);
        assert.equal(
          (await accountProvider(store)).client.apiKey,
          keys.get(store.owner),
        );
        assert.equal((await accountProvider(store)).client.timeout, 30000);
        assert.equal(
          (await accountProvider(store, true)).client.timeout,
          10000,
        );
        const row = (
          await store.query(
            "SELECT value FROM lux_openai_keys WHERE owner=$1",
            [store.owner],
          )
        ).rows[0]!;
        assert(!row.value.includes(keys.get(store.owner)!));
        assert.throws(() => unseal(row.value, "another-owner:openai"));
        assert(
          !(await (await route(store.owner, "GET", ["read"])).text()).includes(
            keys.get(store.owner)!,
          ),
        );
      }
      await assert.rejects(
        () => route(bob.owner, "DELETE", ["cleanup"]),
        /permit/,
      );
      await deleteOpenAIKey(bob);
      assert.equal((await openaiKeyStatus(alice)).configured, true);
      assert.equal((await openaiKeyStatus(bob)).configured, false);
      await saveOpenAIKey(bob, { apiKey: keys.get(bob.owner) });
      const run = await enqueue(alice, agent.id);
      await assert.rejects(
        () => saveOpenAIKey(alice, { apiKey: "sk-test-replacement" }),
        /Stop OpenAI runs/,
      );
      await assert.rejects(() => deleteOpenAIKey(alice), /Stop OpenAI runs/);
      const job = (
        await pool.query(
          "UPDATE lux_jobs SET state='active',machine_id='fake-machine',started_at=now() WHERE run_id=$1 RETURNING *",
          [run.id],
        )
      ).rows[0]!;
      const token = unseal(job.token_box, run.id);
      await alice.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner) VALUES('test-session',$1,$2)",
        [run.id, alice.owner],
      );
      const rpc = (operation: string, method: string, args: unknown[] = []) =>
        workerAPI(
          new Request("https://lux.test/api/worker/" + operation, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              runId: run.id,
              requestId: randomUUID(),
              method,
              args,
            }),
          }),
          operation,
        );
      const bootstrap = await rpc("bootstrap", "get", [WORKER_PROTOCOL]);
      assert(!(await bootstrap.text()).includes(keys.get(alice.owner)!));
      await rpc("provider", "retrieve", ["test-session"]);
      assert.equal(sent.at(-1), `Bearer ${keys.get(alice.owner)}`);
      rejectKey = true;
      try {
        await rpc("provider", "retrieve", ["test-session"]);
        assert.fail("Expected key failure");
      } catch (error) {
        const body = await failure(error).json();
        assert.equal(body.code, "openai_key_invalid");
        assert(!JSON.stringify(body).includes(keys.get(alice.owner)!));
      }
      rejectKey = false;
      await alice.query("UPDATE lux_jobs SET state='blocked' WHERE run_id=$1", [
        run.id,
      ]);
      await requestAccountDeletion(alice);
      await requestAccountDeletion(alice);
      assert.equal((await openaiKeyStatus(alice)).configured, false);
      assert(
        (
          await alice.query(
            "SELECT value FROM lux_openai_keys WHERE owner=$1",
            [alice.owner],
          )
        ).rows[0]!.value,
        "Keep cleanup credential until sessions stop.",
      );
      assert.equal(
        (
          await alice.query("SELECT state FROM lux_jobs WHERE run_id=$1", [
            run.id,
          ])
        ).rows[0]!.state,
        "retiring",
      );
      await assert.rejects(() => enqueue(alice, agent.id), {
        code: "openai_key_required",
      });
      let removed = false;
      class TestFly extends Fly {
        override async get() {
          return {
            id: "fake-machine",
            state: "started",
            name: "test",
            config: {
              metadata: { lux_run: run.id, lux_attempt: job.attempt_id },
            },
          };
        }
        override async destroy() {
          removed = true;
        }
      }
      await dispatch(new TestFly());
      assert(removed);
      assert.equal(sent.at(-1), `Bearer ${keys.get(alice.owner)}`);
      assert.equal(
        (
          await alice.query(
            "SELECT value FROM lux_openai_keys WHERE owner=$1",
            [alice.owner],
          )
        ).rows[0]!.value,
        null,
      );
      assert.equal((await openaiKeyStatus(bob)).configured, true);
      await requestAccountDeletion(bob);
      assert.equal(
        (
          await bob.query("SELECT value FROM lux_openai_keys WHERE owner=$1", [
            bob.owner,
          ])
        ).rows[0]!.value,
        null,
      );
    } finally {
      globalThis.fetch = originalFetch;
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);

async function enqueue(...args: Parameters<typeof nativeEnqueue>) {
  return historicalWorker(args[0], await nativeEnqueue(...args));
}
