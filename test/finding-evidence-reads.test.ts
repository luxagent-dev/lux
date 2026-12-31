// Failures: opening a finding reads each of its saved steps from the database a
// second time, one by one; a step loses its full content; steps come out of
// order, or steps the finding does not link are shown; an expired run's steps
// are shown.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI } from "../src/hosted-api.ts";

test(
  "opening a finding reads its steps once",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    process.env.APP_ORIGIN = "https://lux.test";
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    const save = async (kind: string, data: Record<string, unknown>) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [owner, kind, id, { id, createdAt: new Date().toISOString(), ...data }],
      );
      return id;
    };
    const finding = async (steps: number) => {
      const projectId = randomUUID();
      const runId = await save("run", {
        agentId: randomUUID(),
        state: "completed",
        completedAt: new Date().toISOString(),
        snapshot: { project: { id: projectId, name: "Shop" }, agent: {} },
      });
      const step = (index: number) =>
        save("evidence", {
          runId,
          phase: "explore",
          kind: "http",
          contextId: "main",
          action: { method: "GET", url: "https://shop.test/" },
          observation: { url: "https://shop.test/", body: `summary ${index}` },
        });
      const evidenceIds: string[] = [];
      for (let index = 1; index <= steps; index++)
        evidenceIds.push(await step(index));
      await step(steps + 1);
      const id = await save("finding", {
        runId,
        projectId,
        title: "Checkout fails",
        surface: "https://shop.test/",
        severity: "high",
        status: "confirmed",
        fingerprint: randomUUID(),
        steps: ["Open checkout"],
        evidenceIds: evidenceIds.reverse(),
      });
      return { id, runId };
    };
    let statements = 0;
    const query = store.query.bind(store);
    t.mock.method(store, "query", (...args: Parameters<typeof query>) => {
      statements++;
      return query(...args);
    });
    // Stands in for the content that object storage holds.
    t.mock.method(
      store,
      "hydrate",
      async (data: { observation?: { body?: string } }) =>
        data.observation?.body
          ? {
              ...data,
              observation: {
                ...data.observation,
                body: `full ${data.observation.body}`,
              },
            }
          : data,
    );
    const open = async (id: string) => {
      statements = 0;
      const response = await hostedAPI(
        new Request(`https://lux.test/api/findings/${id}/reproduction`),
        owner,
        undefined,
        store,
      );
      const data = await response.json();
      assert.equal(response.status, 200, JSON.stringify(data));
      return { data, statements };
    };
    try {
      const small = await finding(1),
        large = await finding(40);
      // The first request also makes checks that later ones skip.
      await open(small.id);
      const one = await open(small.id),
        many = await open(large.id);
      assert.deepEqual(
        many.data.evidence.map(
          (item: { observation: { body: string } }) => item.observation.body,
        ),
        Array.from({ length: 40 }, (_, index) => `full summary ${index + 1}`),
      );
      assert.equal(many.data.expired, false);
      assert.equal(
        many.statements,
        one.statements,
        `1 step takes ${one.statements} statements; 40 take ${many.statements}`,
      );
      await pool.query(
        `UPDATE lux_records SET data=data||'{"completedAt":"2020-01-01T00:00:00Z"}' WHERE owner=$1 AND id=$2`,
        [owner, large.runId],
      );
      const expired = await open(large.id);
      assert.deepEqual(expired.data.evidence, []);
      assert.equal(expired.data.expired, true);
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
