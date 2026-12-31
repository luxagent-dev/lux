// Failures: one slow answer from the billing service holds up every other charge;
// a charge is sent twice or skipped; more are sent than allowed; a refused or
// lost charge is marked as sent, or stops the others; it returns while some are
// still being sent.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { deliverPrepaidUsage } from "../src/prepaid.ts";
import { PostgresStore } from "../src/postgres.ts";
import { workTogether } from "./work-together.ts";

test("usage charges are sent together", { timeout: 120000 }, async (t) => {
  const f = await pageFixture();
  const store = new PostgresStore(person(), f.pool);
  process.env.METRONOME_API_TOKEN = "synthetic";
  const sends = workTogether();
  const sent: string[] = [];
  const refuse = new Set<string>();
  t.mock.method(console, "error", () => {});
  t.mock.method(
    globalThis,
    "fetch",
    async (_input: unknown, init: RequestInit) => {
      const [event] = JSON.parse(String(init.body)) as { id: string }[];
      await sends.work();
      sent.push(event!.id);
      if (refuse.has(event!.id)) throw new TypeError("fetch failed");
      return Response.json({});
    },
  );
  try {
    await f.pool.query("INSERT INTO lux_prepaid_accounts(owner) VALUES($1)", [
      store.owner,
    ]);
    const add = async (count: number) => {
      const ids = Array.from({ length: count }, () => randomUUID());
      for (const id of ids)
        await f.pool.query(
          "INSERT INTO lux_metronome_usage_events(transaction_id,owner,run_id,session_id,event) VALUES($1,$2,$3,$1::uuid::text,$4)",
          [id, store.owner, randomUUID(), { id }],
        );
      return ids;
    };
    const states = async () =>
      Object.fromEntries(
        (
          await f.pool.query(
            "SELECT transaction_id::text AS id,status,attempts FROM lux_metronome_usage_events",
          )
        ).rows.map((row) => [row.id, `${row.status} ${row.attempts}`]),
      );
    const first = await add(3);
    refuse.add(first[1]!);
    sends.expect(3);
    await deliverPrepaidUsage(store);
    assert.equal(sends.open, 0);
    assert.equal(sends.most, 3);
    assert.deepEqual([...sent].sort(), [...first].sort());
    let now = await states();
    assert.equal(now[first[0]!], "delivered 1");
    assert.equal(now[first[1]!], "pending 1");
    assert.equal(now[first[2]!], "delivered 1");

    // Never more than eight at once, or more than allowed. Two senders at the
    // same time don't send the same charge.
    await add(24);
    sent.length = 0;
    sends.expect(8);
    await deliverPrepaidUsage(store, 10);
    assert.equal(sent.length, 10);
    assert.equal(sends.most, 8);
    await Promise.all([
      deliverPrepaidUsage(store, 10),
      deliverPrepaidUsage(store, 10),
    ]);
    assert.equal(sent.length, 24);
    assert.equal(new Set(sent).size, 24);
    now = await states();
    assert.equal(
      Object.values(now).filter((state) => state === "delivered 1").length,
      26,
    );
    await deliverPrepaidUsage(store);
    assert.equal(sent.length, 24);
  } finally {
    delete process.env.METRONOME_API_TOKEN;
    await f.close();
  }
});
