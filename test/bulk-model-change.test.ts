// Failures: changing the model of every agent repeats the whole edit for each,
// so the account waits for eight queries per agent; an agent keeps its old model
// or a key of another provider; other settings change; an archived agent
// changes; one agent that can't use the model leaves half of them changed; a
// token that may not start runs changes an agent that starts them on a schedule.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import { performanceDatabase } from "./performance-database.ts";
import { agentSchema, projectSchema, type Agent } from "../src/domain.ts";
import { csrf, hostedAPI } from "../src/hosted-api.ts";
import type { CustomerAccess } from "../src/customer-access.ts";
import { database, PostgresStore } from "../src/postgres.ts";

test(
  "changing the model of every agent does not repeat the whole edit for each",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    Object.assign(process.env, {
      DATABASE_URL: db.url,
      APP_ORIGIN: "https://lux.test",
      LUX_CSRF_SECRET: "bulk-model-change-secret-value-1234567890",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    const pool = database();
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    const change = async (model: string, scopes?: CustomerAccess["scopes"]) => {
      const response = await hostedAPI(
        new Request("https://lux.test/api/account/launch-defaults", {
          method: "PATCH",
          headers: {
            origin: "https://lux.test",
            "content-type": "application/json",
            ...(scopes ? {} : { "x-lux-csrf": csrf(owner) }),
          },
          body: JSON.stringify({ model, applyToExistingAgents: true }),
        }),
        owner,
        scopes && { id: randomUUID(), owner, scopes },
        new PostgresStore(owner, pool),
      );
      assert.equal(response.status, 200);
      return response.json();
    };
    try {
      const shop = await store.insert(
        "project",
        projectSchema.parse({
          name: "Shop",
          origin: "https://shop.example.com",
        }),
      );
      const blog = await store.insert(
        "project",
        projectSchema.parse({
          name: "Blog",
          origin: "https://blog.example.com",
        }),
      );
      const add = async (index: number) => {
        const agent = await store.insert(
          "agent",
          agentSchema.parse({
            projectId: index % 2 ? shop.id : blog.id,
            name: `Agent ${index}`,
            task: `Check page ${index}`,
            model: "gpt-6.2-astra",
            maxMinutes: 5 + (index % 5),
            maxCostCents: 100 + index,
          }),
        );
        return store.update("agent", agent.id, {
          providerKeyId: "team-key",
        });
      };
      const agents: Agent[] = [];
      for (let index = 0; index < 30; index++) agents.push(await add(index));
      const archived = await store.update("agent", (await add(30)).id, {
        archivedAt: new Date().toISOString(),
      });

      // A model that Lux replaced since, as an old agent still has it.
      await pool.query(
        "UPDATE lux_records SET data=jsonb_set(data,'{model}','\"gemini-4-argon\"') WHERE id=$1",
        [agents[4]!.id],
      );
      agents[4] = await store.get("agent", agents[4]!.id);
      let statements = 0;
      const query = Client.prototype.query;
      t.mock.method(Client.prototype, "query", function (
        this: Client,
        ...args: unknown[]
      ) {
        statements++;
        return Reflect.apply(query, this, args);
      } as typeof query);
      const result = await change("claude-sonnet-5-5");
      t.mock.restoreAll();
      assert(
        statements <= agents.length * 2 + 20,
        `${statements} statements for ${agents.length} agents`,
      );
      assert.deepEqual(
        result.agentModels.updated,
        agents.map(({ id, name }) => ({ id, name })),
      );
      assert.deepEqual(result.agentModels.skipped, [
        { id: archived.id, name: archived.name, reason: "archived" },
      ]);
      const settings = ({
        model: _model,
        providerKeyId: _key,
        updatedAt: _at,
        ...rest
      }: Record<string, unknown>) => rest;
      for (const before of agents) {
        const after = await store.get("agent", before.id);
        assert.equal(after.model, "claude-sonnet-5-5");
        assert.equal(after.providerKeyId, undefined);
        assert.deepEqual(settings({ ...after }), settings({ ...before }));
      }
      assert.deepEqual(await store.get("agent", archived.id), archived);

      // A write token may change agents, but not one that runs on a schedule.
      await change("claude-opus-5-5", ["write"]);
      const schedule = (intervalMinutes: number) =>
        pool.query("UPDATE lux_records SET data=data || $2 WHERE id=$1", [
          agents[7]!.id,
          { intervalMinutes, schedulePaymentMethod: "customer_key" },
        ]);
      await schedule(60);
      await assert.rejects(change("claude-sonnet-5-5", ["write"]), {
        status: 403,
        message: /require run permission/,
      });
      assert.equal(
        (await store.get("agent", agents[0]!.id)).model,
        "claude-opus-5-5",
      );
      await change("claude-sonnet-5-5", ["write", "run"]);
      await schedule(0);

      // Google models can't read private code, so nothing changes at all.
      await pool.query("UPDATE lux_records SET data=data || $2 WHERE id=$1", [
        shop.id,
        {
          origin: "https://github.com/acme/shop",
          privateRepository: {},
        },
      ]);
      await assert.rejects(change("gemini-3.1-pro-preview"));
      for (const { id } of agents)
        assert.equal((await store.get("agent", id)).model, "claude-sonnet-5-5");
      const { rows } = await pool.query(
        "SELECT settings->>'model' AS model FROM lux_launch_defaults WHERE owner=$1",
        [owner],
      );
      assert.deepEqual(rows, [{ model: "claude-sonnet-5-5" }]);
    } finally {
      t.mock.restoreAll();
      await pool.end();
      await db.close();
    }
  },
);
