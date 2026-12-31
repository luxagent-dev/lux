// Failure: a run's sandbox is gone, but Lux can't delete its vault or other
// credentials yet. The run waits for that, and its cost counts the wait as
// sandbox time. Runs start through the API; PostgreSQL, the dispatcher and the
// provider adapters are real. Only the providers' own services are stand-ins.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { Sandbox } from "@vercel/sandbox";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { useAfterResponse } from "../src/after-response.ts";
import { saveApiCredential } from "../src/api-credentials.ts";
import { runCost } from "../src/costs.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { csrf, hostedAPI } from "../src/hosted-api.ts";
import { database, PostgresStore } from "../src/postgres.ts";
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
    let startFails = false;
    let cleanupFails = true;
    let environment = false;
    let browser = false;
    const refuse = (status: number) =>
      Response.json({ error: { message: "synthetic" } }, { status });
    const openai = (method: string, path: string) => {
      if (path.startsWith("/v1/vaults")) {
        if (method === "DELETE" && cleanupFails) return refuse(503);
        return Response.json({ id: "vault", metadata: {}, deleted: true });
      }
      if (/\/(turns|items|artifacts|traces)$/.test(path))
        return Response.json({ data: [], has_more: false });
      if (path === "/v1/agents/sessions") {
        if (method === "GET")
          return Response.json({ data: [], has_more: false });
        if (startFails) return refuse(500);
        session = { id: "session", status: "idle", usage: null };
      }
      if (!session) return refuse(404);
      const body = session;
      if (method === "DELETE") session = undefined;
      return Response.json(body);
    };
    let claudeSession = false;
    const anthropic = (method: string, path: string) => {
      if (path.endsWith("/events"))
        return Response.json({ data: [], has_more: false, next_page: null });
      if (path === "/v1/sessions" && method === "GET")
        return Response.json({ data: [], next_page: null });
      if (!path.startsWith("/v1/sessions")) {
        if (cleanupFails && (method === "DELETE" || path.endsWith("/archive")))
          return refuse(503);
        return Response.json({ id: "resource_" + randomUUID(), metadata: {} });
      }
      if (path === "/v1/sessions" && method === "POST") claudeSession = true;
      if (!claudeSession) return refuse(404);
      if (method === "DELETE") claudeSession = false;
      return Response.json({
        id: "sesn_test",
        agent: {
          id: "agent_test",
          model: { id: "claude-sonnet-5-5" },
          system: null,
        },
        environment_id: "env_test",
        status:
          method === "POST" && path === "/v1/sessions" ? "running" : "idle",
        created_at: new Date().toISOString(),
        metadata: {},
        usage: { input_tokens: 20, output_tokens: 10, active_seconds: 600 },
      });
    };
    const google = (method: string, path: string) => {
      if (path.startsWith("/upload/"))
        return new Response("{}", {
          headers: {
            "x-goog-upload-url":
              "https://generativelanguage.googleapis.com/upload/file",
          },
        });
      if (path.startsWith("/v1beta/credentials/") && cleanupFails)
        return refuse(503);
      if (path === "/v1beta/environments") environment = true;
      if (path === "/v1beta/environments/env" && method === "DELETE")
        environment = false;
      if (path.includes("/files/")) return Response.json({ files: [] });
      return Response.json(
        path.startsWith("/v1beta/interactions")
          ? { id: "interaction", status: "completed", steps: [] }
          : { id: "env" },
      );
    };
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const { method, url: address } = new Request(input, init);
        const { hostname, pathname } = new URL(address);
        if (pathname.includes("/models/"))
          return Response.json({ id: pathname.split("/").at(-1) });
        if (hostname === "api.anthropic.com")
          return anthropic(method, pathname);
        if (hostname === "api.openai.com") return openai(method, pathname);
        if (hostname === "browser.example") return new Response("ok");
        assert.equal(hostname, "generativelanguage.googleapis.com");
        return google(method, pathname);
      },
    );
    // Google runs keep their browser in a sandbox of its own.
    const sandbox = {
      cwd: "/workspace",
      domain: () => "https://browser.example",
      writeFiles: async () => {},
      readFileToBuffer: async () => Buffer.from('{"ready":true}'),
      runCommand: async () => ({
        exitCode: 0,
        stdout: async () => "[]",
        stderr: async () => "",
      }),
      stop: async () => {
        browser = false;
      },
      delete: async () => {},
    } as unknown as Awaited<ReturnType<typeof Sandbox.create>>;
    t.mock.method(Sandbox, "create", async () => {
      browser = true;
      return sandbox;
    });
    t.mock.method(Sandbox, "get", async () => sandbox);
    await migrate(pool);
    useAfterResponse(() => {});
    const started = async (model: string, apiCredentials: string[]) => {
      const store = new PostgresStore(`clerk:cleanup_${randomUUID()}`);
      const provider = model.startsWith("claude") ? "anthropic" : "google";
      if (model.startsWith("gemini") || model.startsWith("claude"))
        await store.query(
          "INSERT INTO lux_provider_keys(owner,provider,value,validated) VALUES($1,$2,$3,true)",
          [
            store.owner,
            provider,
            seal("synthetic-key", `${store.owner}:${provider}`),
          ],
        );
      else
        await store.query(
          "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
          [store.owner, seal("sk-test-never-real", `${store.owner}:openai`)],
        );
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.com" }),
      );
      for (const name of apiCredentials)
        await saveApiCredential(store, project.id, {
          name,
          value: `synthetic-${randomUUID()}`,
          hosts: ["api.example.com"],
        });
      const agent = await store.insert(
        "agent",
        agentSchema.parse({ projectId: project.id, model, apiCredentials }),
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
      const { id } = await post(`/agents/${agent.id}/runs`, {});
      return {
        run: () => store.get("run", id),
        stop: () => post(`/runs/${id}/control`, { command: "stop" }),
        // Move everything that was saved about the run into the past.
        wait: async (minutes: number) => {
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
        },
        cost: async () => {
          const { rows } = await store.query(
            "SELECT charged_minutes,charged_cents FROM lux_reservations WHERE run_id=$1",
            [id],
          );
          const cost = await runCost(store, await store.get("run", id));
          return {
            micros: cost.totalEstimatedMicros,
            cents: rows[0].charged_cents as number,
            minutes: rows[0].charged_minutes as number,
          };
        },
      };
    };
    const check = () => dispatchVanilla();

    const claude = await started("claude-sonnet-5-5", []);
    await check();
    assert.equal((await claude.run()).state, "running");
    await claude.wait(10);
    await claude.stop();
    await check();
    assert.equal(claudeSession, false);
    assert.equal((await claude.run()).state, "stopping");
    await claude.wait(60);
    cleanupFails = false;
    await check();
    assert.equal((await claude.run()).state, "stopped");
    const { minutes } = await claude.cost();
    assert(minutes >= 10 && minutes <= 11, `${minutes} minutes`);

    cleanupFails = true;
    // OpenAI removes the session, then refuses to delete the vault.
    const openaiRun = await started("gpt-6.2-sol", ["Shop"]);
    await check();
    assert.equal((await openaiRun.run()).state, "running");
    await openaiRun.wait(10);
    await openaiRun.stop();
    await check();
    assert.equal(session, undefined, "The sandbox is gone");
    assert.equal((await openaiRun.run()).state, "stopping");
    await openaiRun.wait(3 * 60);
    cleanupFails = false;
    await check();
    assert.equal((await openaiRun.run()).state, "stopped");
    // One 20-minute block for the 10 minutes that it ran.
    const openaiCost = await openaiRun.cost();
    assert.equal(openaiCost.micros, 30000);
    assert.equal(openaiCost.cents, 3);
    assert(openaiCost.minutes <= 11, `${openaiCost.minutes} minutes`);

    // The start got no usable answer, and OpenAI lists no session for it.
    startFails = cleanupFails = true;
    const unconfirmed = await started("gpt-6.2-sol", ["Shop"]);
    await check();
    assert.equal((await unconfirmed.run()).sessionCreating, true);
    await unconfirmed.wait(10);
    await unconfirmed.stop();
    await check();
    await unconfirmed.wait(20);
    await check();
    assert.equal((await unconfirmed.run()).state, "stopping");
    await unconfirmed.wait(3 * 60);
    cleanupFails = false;
    await check();
    assert.equal((await unconfirmed.run()).state, "stopped");
    assert.equal((await unconfirmed.cost()).micros, 30000);

    // Google removes the sandbox and browser, then keeps a credential.
    cleanupFails = true;
    const googleRun = await started("gemini-4-hydrogen", []);
    await check();
    assert.equal((await googleRun.run()).state, "running");
    assert(environment && browser);
    await googleRun.wait(10);
    await googleRun.stop();
    await check();
    assert(!environment && !browser, "The sandbox and browser are gone");
    assert.equal((await googleRun.run()).state, "stopping");
    const before = await googleRun.cost();
    await googleRun.wait(3 * 60);
    cleanupFails = false;
    await check();
    assert.equal((await googleRun.run()).state, "stopped");
    const googleCost = await googleRun.cost();
    assert(googleCost.micros > 0);
    assert.equal(googleCost.micros, before.micros);
    assert(googleCost.minutes <= 11, `${googleCost.minutes} minutes`);
  },
);
