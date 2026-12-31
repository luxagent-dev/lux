// Failures: listing the saved regression tests, or saving one again, loads
// every agent of the account; an ordinary agent is listed, a saved test is
// missed, or the order changes; saving a bug's test again makes a second one;
// a test of another bug or account is returned.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { saveRegression } from "../src/regression-tests.ts";

test(
  "saved regression tests are read without the other agents",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    process.env.APP_ORIGIN = "https://lux.test";
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
    let agents = 0;
    const query = PostgresStore.prototype.query;
    t.mock.method(
      PostgresStore.prototype,
      "query",
      async function (this: PostgresStore, sql: string, values?: unknown[]) {
        const result = await query.call(this, sql, values);
        agents += result.rows.filter(
          ({ data }) => data?.projectId && data?.task,
        ).length;
        return result;
      },
    );
    try {
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://shop.test" }),
      );
      const save = (
        name: string,
        extra: object = {},
        projectId = project.id,
        to = store,
      ) =>
        to.insert("agent", {
          ...agentSchema.parse({ projectId, name }),
          ...extra,
        });
      const run = await store.insert("run", {
        agentId: randomUUID(),
        snapshot: { project, agent: { mode: "first" } },
        state: "completed",
      } as never);
      const bug = async () =>
        (
          await store.insert("finding", {
            projectId: project.id,
            runId: run.id,
            title: "Checkout fails",
            status: "confirmed",
          } as never)
        ).id;
      const [first, second] = [await bug(), await bug()];
      const other = new PostgresStore("test:other", pool);
      const elsewhere = await other.insert(
        "project",
        projectSchema.parse({ origin: "https://other.test" }),
      );
      for (let index = 0; index < 60; index++) await save(`Agent ${index}`);
      const saved = await save("Saved", { regression: { findingId: first } });
      await save("Empty", { regression: null, nativeRegression: null });
      const again = await save("Again", { regression: { findingId: second } });
      const native = await save("Native", {
        nativeRegression: { findingId: first },
      });
      await save(
        "Elsewhere",
        { regression: { findingId: first } },
        elsewhere.id,
        other,
      );

      agents = 0;
      const response = await hostedAPI(
        new Request("https://lux.test/api/regressions"),
        store.owner,
        undefined,
        store,
      );
      assert.deepEqual(await response.json(), [native, again, saved]);
      assert.equal(agents, 3, `Listing the tests read ${agents} agents`);

      for (const [finding, expected] of [
        [first, saved],
        [second, again],
      ] as const) {
        agents = 0;
        assert.deepEqual(await saveRegression(store, finding), expected);
        assert(agents <= 2, `Saving a test read ${agents} agents`);
      }
    } finally {
      t.mock.restoreAll();
      await pool.end();
      await db.close();
    }
  },
);
