import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { requestedAgent } from "../src/chat-run.ts";
import { runSourceCosts } from "../src/costs.ts";
import type { PostgresStore } from "../src/postgres.ts";

test("chat requests select one saved agent without changing its task", () => {
  const id = randomUUID();
  assert.deepEqual(requestedAgent(`start ${id}`), { id });
  assert.deepEqual(requestedAgent("find a bug in my app"), { name: "my app" });
  assert.deepEqual(requestedAgent("test Checkout"), { name: "Checkout" });
  assert.throws(() => requestedAgent("create a new unlimited agent"));
  assert.throws(() => requestedAgent("start somebody-else"));
});

test("monthly source costs rate model sessions once and include worker use", async () => {
  const slack = randomUUID();
  const legacy = randomUUID();
  const queries: string[] = [];
  const store = {
    owner: "owner",
    async query(sql: string) {
      queries.push(sql);
      if (sql.includes("FROM lux_records WHERE"))
        return {
          rows: [
            {
              id: slack,
              data: {
                source: "slack",
                billing: { markupPercent: 30 },
                snapshot: { agent: { mode: "first" } },
              },
            },
            { id: legacy, data: { snapshot: { agent: { mode: "first" } } } },
          ],
        };
      if (sql.includes("FROM lux_model_usage"))
        return {
          rows: [
            {
              run_id: slack,
              session_cost: 100,
              turn_cost: 120,
              markup_percent: 30,
            },
            {
              run_id: legacy,
              session_cost: 50,
              turn_cost: 40,
              markup_percent: 0,
            },
          ],
        };
      if (sql.includes("FROM lux_reservations"))
        return { rows: [{ run_id: slack, worker_estimated_usd_micros: 300 }] };
      return { rows: [] };
    },
  } as unknown as PostgresStore;
  const result = await runSourceCosts(store);
  assert.deepEqual(result.sources, [
    {
      source: "slack",
      runs: 1,
      modelEstimatedMicros: 156,
      workerEstimatedMicros: 300,
      sandboxEstimatedMicros: 0,
    },
    {
      source: "unattributed",
      runs: 1,
      modelEstimatedMicros: 50,
      workerEstimatedMicros: 0,
      sandboxEstimatedMicros: 0,
    },
  ]);
  assert.equal(queries.length, 4);
});
