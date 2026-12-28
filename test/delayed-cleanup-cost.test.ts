// Failure: Lux removes a run's sandbox, but can't delete the vault with its API
// token yet. The run waits for that, and its cost counts the wait as sandbox
// time. The run starts through the API; PostgreSQL, the dispatcher and the
// provider adapter are real. Only OpenAI's HTTP API is a stand-in.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { useAfterResponse } from "../src/after-response.ts";
import { saveApiCredential } from "../src/api-credentials.ts";
import { runCost } from "../src/costs.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { csrf, hostedAPI } from "../src/hosted-api.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { AgentsAPI } from "../src/provider.ts";
import { seal } from "../src/secrets.ts";
import { dispatchVanilla } from "../src/vanilla.ts";

test(
  "a run is not charged for sandbox time while the rest of its cleanup waits",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const schema = `cleanup_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url.href });
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      LUX_RUNTIME: "hosted",
      LUX_CSRF_SECRET: "test-only",
      APP_ORIGIN: "https://lux.test",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "test",
      CLERK_SECRET_KEY: "test",
      CLERK_WEBHOOK_SIGNING_SECRET: "test",
      CRON_SECRET: "test",
      S3_BUCKET: "fixture",
      AWS_REGION: "us-east-1",
    });
    const pool = database();
    t.after(async () => {
      useAfterResponse(undefined);
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    t.mock.method(S3Client.prototype, "send", async () => ({}));
    let session: { id: string; status: string; usage: null } | undefined;
    let vaultFails = true;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const { method, url: address } = new Request(input, init);
        const { hostname, pathname } = new URL(address);
        assert.equal(hostname, "api.openai.com");
        const refuse = (status: number) =>
          Response.json({ error: { message: "synthetic" } }, { status });
        if (pathname.startsWith("/v1/models/"))
          return Response.json({ id: pathname.split("/").at(-1) });
        if (pathname.startsWith("/v1/vaults")) {
          if (method === "DELETE" && vaultFails) return refuse(503);
          return Response.json({ id: "vault", metadata: {}, deleted: true });
        }
        if (/\/(turns|items|artifacts|traces)$/.test(pathname))
          return Response.json({ data: [], has_more: false });
        if (method === "POST" && pathname === "/v1/agents/sessions")
          session = { id: "session", status: "idle", usage: null };
        if (!session) return refuse(404);
        const body = session;
        if (method === "DELETE") session = undefined;
        return Response.json(body);
      },
    );
    await migrate(pool);
    const store = new PostgresStore(`clerk:cleanup_${randomUUID()}`);
    await store.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [store.owner, seal("sk-test-never-real", `${store.owner}:openai`)],
    );
    const project = await store.insert(
      "project",
      projectSchema.parse({ origin: "https://example.com" }),
    );
    await saveApiCredential(store, project.id, {
      name: "Shop",
      value: `synthetic-${randomUUID()}`,
      hosts: ["api.example.com"],
    });
    const agent = await store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, apiCredentials: ["Shop"] }),
    );
    const post = async (path: string, body: unknown) => {
      const response = await hostedAPI(
        new Request(`https://lux.test/api${path}`, {
          method: "POST",
          headers: {
            origin: "https://lux.test",
            "x-lux-csrf": csrf(store.owner),
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
        store.owner,
        undefined,
        store,
      );
      assert(response.ok, await response.clone().text());
      return (await response.json()) as { id: string };
    };
    const check = () =>
      dispatchVanilla(5, true, new AgentsAPI("sk-test-never-real"));
    // Move everything that was saved about the run into the past.
    const wait = async (minutes: number) => {
      await store.query(
        `UPDATE lux_reservations SET
           machine_started_at=machine_started_at-$2*interval '1 minute',
           machine_stopped_at=machine_stopped_at-$2*interval '1 minute'
         WHERE run_id=$1`,
        [id, minutes],
      );
      const run = await store.get("run", id);
      const earlier = (time?: string) =>
        time && new Date(Date.parse(time) - minutes * 60000).toISOString();
      await store.update("run", id, {
        vanillaStartedAt: earlier(run.vanillaStartedAt),
        stoppingAt: earlier(run.stoppingAt),
      });
    };
    useAfterResponse(() => {});
    const { id } = await post(`/agents/${agent.id}/runs`, {});
    await check();
    assert.equal((await store.get("run", id)).state, "running");
    await wait(10);
    await post(`/runs/${id}/control`, { command: "stop" });
    await check();
    assert.equal(session, undefined, "The sandbox is gone");
    assert.equal((await store.get("run", id)).state, "stopping");
    await wait(3 * 60);
    vaultFails = false;
    await check();

    const run = await store.get("run", id);
    assert.equal(run.state, "stopped");
    const { rows } = await store.query(
      "SELECT charged_minutes,charged_cents FROM lux_reservations WHERE run_id=$1",
      [id],
    );
    // One 20-minute block for the 10 minutes that it ran.
    assert.equal((await runCost(store, run)).sandbox.estimatedMicros, 30000);
    assert.equal(rows[0].charged_cents, 3);
    assert(rows[0].charged_minutes <= 11, `${rows[0].charged_minutes} minutes`);
  },
);
