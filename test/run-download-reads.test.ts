// Failures: downloading a run or its trace reads every saved step from the
// database a second time, one by one; a step loses the content kept in object
// storage; steps come out of order or from another run; an expired run's steps
// are downloaded.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI } from "../src/hosted-api.ts";

test(
  "downloading a run reads its steps once",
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
    const run = () =>
      save("run", {
        agentId: randomUUID(),
        state: "completed",
        phase: "explore",
        completedAt: new Date().toISOString(),
        snapshot: {
          project: { id: randomUUID(), name: "Shop" },
          agent: { name: "Checkout", mode: "vanilla", model: "gpt-5" },
        },
      });
    const step = (runId: string, index: number, trace = {}) =>
      save("evidence", {
        runId,
        phase: "explore",
        kind: "trace",
        action: {},
        observation: { body: `summary ${index}` },
        trace: {
          source: `step:${index}`,
          spanId: index.toString(16).padStart(16, "0"),
          type: "tool",
          name: `Step ${index}`,
          status: "completed",
          ...trace,
        },
      });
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
          ? { ...data, observation: { body: `full ${data.observation.body}` } }
          : data,
    );
    const download = async (runId: string, kind: string) => {
      statements = 0;
      const response = await hostedAPI(
        new Request(`https://lux.test/api/runs/${runId}/${kind}`),
        owner,
        undefined,
        store,
      );
      assert.equal(response.status, 200);
      return { data: await response.json(), statements };
    };
    try {
      const small = await run(),
        large = await run();
      await step(small, 1);
      for (let index = 1; index <= 90; index++) await step(large, index);
      await step(large, 91, { fragmentOf: "1" });

      // The first request also makes checks that later ones skip.
      await download(small, "trace");
      const trace = await download(large, "trace");
      assert.deepEqual(
        trace.data.resourceSpans[0].scopeSpans[0].spans
          .slice(1)
          .map((span: { name: string; events: unknown[] }) => [
            span.name,
            JSON.stringify(span.events).includes(
              `full summary ${span.name.slice(5)}"`,
            ),
          ]),
        Array.from({ length: 90 }, (_, index) => [`Step ${index + 1}`, true]),
      );
      const whole = await download(large, "export");
      assert.deepEqual(
        whole.data.evidence.map(
          (item: { observation: { body: string } }) => item.observation.body,
        ),
        Array.from({ length: 91 }, (_, index) => `full summary ${index + 1}`),
      );
      for (const [kind, result] of [
        ["trace", trace],
        ["export", whole],
      ] as const) {
        const one = await download(small, kind);
        assert.equal(
          result.statements,
          one.statements,
          `${kind}: 1 step takes ${one.statements} statements; 90 take ${result.statements}`,
        );
      }

      await pool.query(
        `UPDATE lux_records SET data=data||'{"completedAt":"2020-01-01T00:00:00Z"}' WHERE owner=$1 AND id=$2`,
        [owner, large],
      );
      const expired = await download(large, "export");
      assert.deepEqual(expired.data.evidence, []);
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
