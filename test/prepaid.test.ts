import { test } from "node:test";
import assert from "node:assert/strict";
import { MODEL } from "../src/domain.ts";
import type { Run } from "../src/domain.ts";
import type { PostgresStore } from "../src/postgres.ts";
import { reservePrepaid, settlePrepaid } from "../src/prepaid.ts";

test("prepaid admission reserves a funded run and settlement bills one session", async () => {
  const previous = process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
  process.env.LUX_HOSTED_ANTHROPIC_API_KEY = "sk-ant-lux-test";
  const writes: { sql: string; values: unknown[] }[] = [];
  const run = {
    id: "00000000-0000-4000-8000-000000000001",
    billing: { mode: "prepaid", markupPercent: 30 },
    snapshot: { agent: { maxCostCents: 0 } },
  } as Run;
  const store = {
    owner: "clerk:test",
    transaction: async (fn: () => Promise<unknown>) => fn(),
    update: async (_kind: string, _id: string, change: object) => ({
      ...run,
      ...change,
    }),
    query: async (sql: string, values: unknown[] = []) => {
      writes.push({ sql, values });
      if (
        sql.includes("UPDATE lux_prepaid_accounts") &&
        sql.includes("RETURNING owner")
      )
        return { rowCount: 1, rows: [{ owner: "clerk:test" }] };
      if (sql.includes("interval '24 hours'"))
        return { rows: [{ micros: "0" }] };
      if (sql.includes("SELECT reserved_usd_micros,settled_at"))
        return { rows: [{ reserved_usd_micros: "1300000", settled_at: null }] };
      if (sql.includes("SELECT session_id,closed"))
        return { rows: [{ session_id: "sess_test", closed: true }] };
      if (sql.includes("SELECT metronome_customer_id,available_usd_micros"))
        return {
          rows: [
            {
              metronome_customer_id: "00000000-0000-4000-8000-000000000002",
              available_usd_micros: "0",
            },
          ],
        };
      if (sql.includes("FROM lux_model_usage"))
        return {
          rows: [
            {
              session_id: "sess_test",
              turn_id: "__session__",
              state: "estimated",
              model: MODEL,
              input_tokens: "100",
              cached_input_tokens: "10",
              output_tokens: "20",
              estimated_usd_micros: "100000",
            },
            {
              session_id: "sess_test",
              turn_id: "turn_test",
              state: "estimated",
              model: MODEL,
              input_tokens: "100",
              cached_input_tokens: "10",
              output_tokens: "20",
              estimated_usd_micros: "100000",
            },
          ],
        };
      return { rowCount: 1, rows: [] };
    },
  } as unknown as PostgresStore;
  try {
    const saved = await reservePrepaid(store, run);
    assert.equal(saved.prepaidBudgetCents, 100);
    assert(
      writes.some(
        ({ sql, values }) =>
          sql.includes("RETURNING owner") && values[1] === 1300000,
      ),
    );
    delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
    await settlePrepaid(store, saved);
    const event = writes.find(({ sql }) =>
      sql.includes("INSERT INTO lux_metronome_usage_events"),
    );
    assert(event);
    assert.deepEqual((event.values[4] as { properties: object }).properties, {
      model: `openai/${MODEL}`,
      provider: "openai",
      input_tokens: 90,
      cached_input_tokens: 10,
      output_tokens: 20,
      cached_write_tokens: 0,
    });
    const settlement = writes.find(({ sql }) =>
      sql.includes("SET charged_usd_micros"),
    );
    assert.deepEqual(settlement?.values.slice(2), [130000, 0, false]);
    assert(
      writes.some(
        ({ sql, values }) =>
          sql.includes("available_usd_micros=available_usd_micros+$2") &&
          values[1] === 1170000,
      ),
    );
  } finally {
    if (previous === undefined) delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
    else process.env.LUX_HOSTED_ANTHROPIC_API_KEY = previous;
  }
});

test("unknown model use keeps the reservation until usage can be checked", async () => {
  const previous = process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
  process.env.LUX_HOSTED_ANTHROPIC_API_KEY = "sk-ant-lux-test";
  const writes: string[] = [];
  const run = {
    id: "00000000-0000-4000-8000-000000000003",
    billing: { mode: "prepaid", markupPercent: 30 },
  } as Run;
  const store = {
    owner: "clerk:test",
    transaction: async (fn: () => Promise<unknown>) => fn(),
    query: async (sql: string) => {
      writes.push(sql);
      if (sql.includes("interval '24 hours'"))
        return { rows: [{ micros: "0" }] };
      if (sql.includes("SELECT reserved_usd_micros,settled_at"))
        return { rows: [{ reserved_usd_micros: "1300000", settled_at: null }] };
      if (sql.includes("SELECT session_id,closed"))
        return { rows: [{ session_id: "sess_unknown", closed: true }] };
      if (sql.includes("SELECT metronome_customer_id,available_usd_micros"))
        return {
          rows: [
            { metronome_customer_id: "metro_test", available_usd_micros: "0" },
          ],
        };
      if (sql.includes("FROM lux_model_usage"))
        return { rows: [{ session_id: "sess_unknown", state: "unknown" }] };
      return { rows: [] };
    },
  } as unknown as PostgresStore;
  try {
    await settlePrepaid(store, run);
    assert(writes.some((sql) => sql.includes("SET metering_unknown=true")));
    assert(!writes.some((sql) => sql.includes("SET charged_usd_micros")));
    assert(
      !writes.some((sql) =>
        sql.includes("INSERT INTO lux_metronome_usage_events"),
      ),
    );
    assert(
      !writes.some((sql) =>
        sql.includes("available_usd_micros=available_usd_micros+$2"),
      ),
    );
  } finally {
    if (previous === undefined) delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
    else process.env.LUX_HOSTED_ANTHROPIC_API_KEY = previous;
  }
});
