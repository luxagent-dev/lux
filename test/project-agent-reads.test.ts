// Failures: saving an agent, or changing or deleting a project, loads every
// agent of the account; an agent in another project takes a name, keeps a
// project from being deleted or allows a credential; a second agent of the
// same project gets a name that is taken; an agent keeps an old model name.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { csrf, failure, hostedAPI } from "../src/hosted-api.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

test(
  "saving an agent or a project reads only that project's agents",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    process.env.APP_ORIGIN = "https://lux.test";
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    process.env.LUX_CSRF_SECRET = randomBytes(32).toString("base64");
    const pool = database();
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    let seen = new Set<string>();
    const query = PostgresStore.prototype.query;
    t.mock.method(
      PostgresStore.prototype,
      "query",
      async function (this: PostgresStore, sql: string, values?: unknown[]) {
        const result = await query.call(this, sql, values);
        for (const { data } of result.rows)
          if (data?.projectId && data?.task) seen.add(data.id);
        return result;
      },
    );
    const request = async (path: string, method: string, body?: unknown) => {
      seen = new Set();
      const response = await hostedAPI(
        new Request(`https://lux.test/api${path}`, {
          method,
          headers: {
            origin: "https://lux.test",
            "content-type": "application/json",
            "x-lux-csrf": csrf(owner),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        owner,
        undefined,
        store,
      ).catch(failure);
      return { status: response.status, body: await response.json() };
    };
    try {
      const origin = "https://github.com/acme/shop";
      const newProject = (address: string) =>
        store.insert("project", projectSchema.parse({ origin: address }));
      const shop = await newProject(origin);
      const other = await newProject("https://other.test");
      const spare = await newProject("https://spare.test");
      const agent = (projectId: string, extra: object = {}) => ({
        ...agentSchema.parse({ projectId }),
        ...extra,
      });
      for (let index = 0; index < 60; index++)
        await store.insert(
          "agent",
          agent(other.id, {
            name: index ? `Agent ${index}` : "acme/shop",
            task: randomBytes(900).toString("base64"),
            ...(index
              ? {}
              : { software: { credentials: [{ variable: "API_KEY" }] } }),
          }),
        );
      await pool.query(
        `UPDATE lux_records SET data=data||'{"model":"gemini-4-argon"}'
         WHERE id=(SELECT id FROM lux_records WHERE owner=$1 AND kind='agent' ORDER BY sequence LIMIT 1)`,
        [owner],
      );
      const listed = await store.projectAgents(other.id);
      assert.deepEqual(listed, await store.list("agent"));
      assert.equal(listed.at(-1)!.model, "gemini-4-carbon");
      assert.deepEqual(await store.projectAgents(shop.id), []);
      const input = { projectId: shop.id, maxCostCents: 100 };

      // The name follows the repository. Only this project's agents take names.
      const first = await request("/agents", "POST", input);
      assert.equal(first.status, 201, JSON.stringify(first.body));
      assert.equal(first.body.name, "acme/shop");
      assert(seen.size <= 1, `Creating read ${seen.size} agents`);
      const second = await request("/agents", "POST", input);
      assert.equal(second.body.name, "acme/shop 2");
      assert(seen.size <= 2, `Creating again read ${seen.size} agents`);

      const edited = await request(`/agents/${second.body.id}`, "PUT", {
        ...input,
        name: second.body.name,
        task: "Read the checkout code",
      });
      assert.equal(edited.status, 200, JSON.stringify(edited.body));
      assert.equal(edited.body.name, "acme/shop 2");
      assert(seen.size <= 2, `Editing read ${seen.size} agents`);

      const changed = await request(`/projects/${shop.id}`, "PATCH", {
        notes: "Ask before you buy",
      });
      assert.equal(changed.status, 200, JSON.stringify(changed.body));
      assert(seen.size <= 2, `Changing the project read ${seen.size} agents`);

      const secret = { name: "API_KEY", value: "abc" };
      const refused = await request(
        `/projects/${shop.id}/credentials`,
        "PUT",
        secret,
      );
      assert.equal(refused.status, 400);
      assert.match(refused.body.error, /not configured/);
      assert(seen.size <= 2, `Saving a password read ${seen.size} agents`);

      const kept = await request(`/projects/${shop.id}`, "DELETE");
      assert.equal(kept.status, 409);
      assert.match(kept.body.error, /agents first/);
      const removed = await request(`/projects/${spare.id}`, "DELETE");
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      assert.equal(seen.size, 0, `Deleting read ${seen.size} agents`);
    } finally {
      t.mock.restoreAll();
      await pool.end();
      await db.close();
    }
  },
);
