// Exercise saved agents, defaults, workspace policies and run pricing with
// PostgreSQL and an offline Google fixture.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { enqueue } from "../src/hosted-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";
import { acceptedModel, modelCommandResult } from "../src/model-command.ts";
import { discordModelChoices } from "../src/discord-slash.ts";
import { modelRates } from "../src/models.ts";

const ARGON = "gemini-4-argon";
const CARBON = "gemini-4-carbon";

test(
  "agents on a replaced model run on its replacement",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const previous = { ...process.env };
    Object.assign(process.env, {
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_offline",
      CLERK_SECRET_KEY: "sk_test_offline",
      CLERK_WEBHOOK_SIGNING_SECRET: "offline",
      VERCEL: "1",
    });
    const asked: string[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        assert.equal(url.hostname, "generativelanguage.googleapis.com");
        assert.equal(request.method, "GET", "A test must not start paid work.");
        const model = /\/models\/([^/]+)$/.exec(url.pathname)?.[1];
        if (model) asked.push(model);
        return model === ARGON
          ? Response.json({ error: { status: "NOT_FOUND" } }, { status: 404 })
          : Response.json({ name: model, environments: [] });
      },
    );
    const f = await enterpriseFixture("replaced-model");
    const person = () => `user_replaced_${randomUUID().replaceAll("-", "")}`;
    const saveKey = (owner: string) =>
      f.pool.query(
        "INSERT INTO lux_provider_keys(owner,provider,value,validated) VALUES($1,'google',$2,true)",
        [owner, seal("google-offline", `${owner}:google`)],
      );
    try {
      const user = person();
      const owner = `clerk:${user}`;
      await saveKey(owner);
      const call = async (
        path: string,
        method = "GET",
        body?: unknown,
        workspace?: string,
      ) => f.call(user, path, method, body, workspace);
      const create = async (model: string, workspace?: string, cents = 50) => {
        const project = await call(
          "/projects",
          "POST",
          { origin: `https://${randomUUID()}.example.test` },
          workspace,
        );
        const agent = await call(
          "/agents",
          "POST",
          {
            projectId: project.data.id,
            model,
            maxMinutes: 1,
            maxCostCents: cents,
          },
          workspace,
        );
        assert.equal(agent.status, 201, JSON.stringify(agent.data));
        return agent.data;
      };

      // The monthly spending limit still stops a run that costs too much.
      const costly = await create(ARGON, undefined, 20000);
      const refused = await call(`/agents/${costly.id}/runs`, "POST", {});
      assert.equal(refused.status, 429, JSON.stringify(refused.data));
      assert.match(refused.data.error, /limit/i);

      // The API accepts the old name and saves Carbon.
      const agent = await create(ARGON);
      assert.equal(agent.model, CARBON);
      assert.equal(acceptedModel("Gemini 4 Argon"), CARBON);
      assert.equal(acceptedModel(ARGON), CARBON);
      await f.pool.query(
        "UPDATE lux_records SET data=data || jsonb_build_object('model',$1::text) WHERE owner=$2 AND kind='agent' AND id=$3",
        [ARGON, owner, agent.id],
      );
      const preflight = (
        await call(`/agents/${agent.id}/preflight`, "POST", {})
      ).data;
      assert.equal(preflight.model, CARBON);
      assert.match(
        JSON.stringify(preflight.checks),
        /Gemini 4 Carbon is ready/,
      );
      const started = await call(`/agents/${agent.id}/runs`, "POST", {});
      assert.equal(started.status, 201, JSON.stringify(started.data));
      assert.equal(started.data.model, CARBON);
      assert.equal(started.data.billing.modelPrice.model, CARBON);
      assert.equal(started.data.snapshot.agent.maxCostCents, 50);
      assert.deepEqual([...new Set(asked)], [CARBON]);
      assert.equal((await call(`/agents/${agent.id}`)).data.model, CARBON);
      const { input, cached, output } = modelRates(ARGON);
      const carbon = modelRates(CARBON);
      assert.deepEqual(
        { input, cached, output },
        {
          input: carbon.input,
          cached: carbon.cached,
          output: carbon.output,
        },
      );

      // A scheduled run takes the same path.
      const store = new PostgresStore(owner, f.pool);
      const scheduled = await create(ARGON);
      await store.update("agent", scheduled.id, {
        model: ARGON,
        intervalMinutes: 60,
        nextRunAt: Date.now() - 1000,
      });
      assert.equal((await enqueue(store, scheduled.id, true)).model, CARBON);
      // Nothing offers it, and every place that names the model says Carbon.
      const { models } = (await call("/models")).data;
      const ids = models.map((item: { id: string }) => item.id);
      assert(ids.includes(CARBON) && !ids.includes(ARGON));
      assert.deepEqual(discordModelChoices("argon"), []);
      assert.match(
        modelCommandResult(`/agents/${agent.id}`, agent)!,
        /Gemini 4 Carbon/,
      );
      assert.equal(
        (await call("/account/launch-defaults", "PATCH", { model: ARGON }))
          .status,
        200,
      );

      assert.equal((await call("/account/launch-defaults")).data.model, CARBON);
      await f.pool.query(
        "UPDATE lux_launch_defaults SET settings=jsonb_build_object('model',$1::text) WHERE owner=$2",
        [ARGON, owner],
      );
      assert.equal((await call("/account/launch-defaults")).data.model, CARBON);

      // Existing policies and new requests agree on the same model.
      const company = (await call("/workspaces", "POST", { name: "Acme" })).data
        .owner;
      await saveKey(company);
      const old = await create(ARGON, company);
      const fresh = await create(CARBON, company);
      const allow = async (model: string) => {
        const { revision, ...rules } = (
          await call("/workspace/policy", "GET", undefined, company)
        ).data;
        const saved = await call(
          "/workspace/policy",
          "PUT",
          { ...rules, models: [model], expectedRevision: revision },
          company,
        );
        assert.equal(saved.status, 200, JSON.stringify(saved.data));
      };
      const run = (id: string) =>
        call(`/agents/${id}/runs`, "POST", {}, company);
      await allow(ARGON);
      await f.pool.query(
        "UPDATE lux_workspace_policies SET policy=policy || jsonb_build_object('models',jsonb_build_array($1::text)) WHERE owner=$2",
        [ARGON, company],
      );
      assert.deepEqual(
        (await call("/workspace/policy", "GET", undefined, company)).data
          .models,
        [CARBON],
      );
      assert.equal((await run(fresh.id)).status, 201);
      const kept = await run(old.id);
      assert.equal(kept.status, 201, JSON.stringify(kept.data));
      assert.equal(kept.data.model, CARBON);
      const second = await create(ARGON, company);
      await allow("gemini-4-neon");
      assert.equal((await run(second.id)).status, 403);
      assert(!asked.includes(ARGON));
    } finally {
      await f.close();
      for (const key of Object.keys(process.env))
        if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
    }
  },
);
