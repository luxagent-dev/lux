// Failures: every check of a run asks for its steps, waits, and only then asks
// for its turns; a turn is saved before the steps, or twice; the next check
// starts again from the first turn; a failure to read the turns loses the steps
// that were read, or is never reported; the turns are asked for twice.
import test from "node:test";
import assert from "node:assert/strict";
import { captureSessionTrace } from "../src/traces.ts";
import type { AgentsAPI } from "../src/provider.ts";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { pageFixture } from "./page-fixture.ts";

test("a run's steps and turns are read together", async (t) => {
  const f = await pageFixture();
  const storage = await enterpriseStorage();
  t.mock.method(console, "error", () => {});
  const asked: string[] = [];
  let open = 0,
    most = 0,
    fail = "",
    steps = 3,
    turns = 1;
  const read = async (
    kind: string,
    after: string | undefined,
    count: number,
  ) => {
    asked.push(`${kind} ${after ?? "start"}`);
    most = Math.max(most, ++open);
    await new Promise((done) => setTimeout(done, 40));
    open--;
    if (fail === kind) throw new Error(`No ${kind}.`);
    const from = after ? Number(after.split("-")[1]) + 1 : 0;
    const numbers = Array.from({ length: count }, (_, n) => n)
      .slice(from)
      .slice(0, 100);
    return { numbers, has_more: from + numbers.length < count };
  };
  const session = { id: "sess_1", status: "running", usage: null };
  const api = {
    withTraceSnapshot: (_id: string, work: () => Promise<unknown>) => work(),
    retrieve: async () => session,
    listItems: async (_id: string, { after }: { after?: string }) => {
      const { numbers, has_more } = await read("items", after, steps);
      return {
        has_more,
        data: numbers.map((n) => ({
          id: `item-${n}`,
          type: "message",
          role: "assistant",
          turn_id: "turn-0",
          status: "completed",
          content: [{ type: "output_text", text: `Step ${n}` }],
        })),
      };
    },
    listTurns: async (_id: string, { after }: { after?: string }) => {
      const { numbers, has_more } = await read("turns", after, turns);
      return {
        has_more,
        data: numbers.map((n) => ({
          id: `turn-${n}`,
          status: "completed",
          created_at: 1,
          completed_at: 2,
          usage: null,
        })),
      };
    },
  } as unknown as AgentsAPI;
  const id = await f.save("run", {
    state: "running",
    phase: "explore",
    sessionId: session.id,
    snapshot: { project: {}, agent: { mode: "vanilla", task: "Look" } },
  });
  const check = async () => {
    asked.length = 0;
    most = 0;
    return captureSessionTrace(
      f.store,
      await f.store.get("run", id),
      api,
      session as never,
      [],
    );
  };
  const saved = async () =>
    (
      await f.pool.query(
        "SELECT data#>>'{trace,source}' AS source FROM lux_records WHERE owner=$1 AND kind='evidence' ORDER BY sequence",
        [f.workspace],
      )
    ).rows.map((row) => String(row.source).split(":").slice(0, 3).join(":"));
  try {
    assert.equal(await check(), true);
    assert.equal(most, 2);
    assert.deepEqual(asked.toSorted(), ["items start", "turns start"]);
    assert.deepEqual((await saved()).slice(1), [
      "item:sess_1:item-0",
      "item:sess_1:item-1",
      "item:sess_1:item-2",
      "turn:sess_1:turn-0",
    ]);

    // The next check continues, and reads every page of a long history.
    steps = 5;
    turns = 230;
    assert.equal(await check(), true);
    assert.deepEqual(
      asked.filter((call) => call.startsWith("turns")),
      ["turns turn-0", "turns turn-100", "turns turn-200"],
    );
    assert(asked.includes("items item-2"));
    const all = await saved();
    assert.equal(new Set(all).size, all.length);
    assert.equal(all.filter((source) => source.startsWith("turn")).length, 230);
    assert.equal(all.filter((source) => source.startsWith("item")).length, 5);

    // Without turns, the steps are kept and the check still fails.
    steps = 7;
    fail = "turns";
    await assert.rejects(check(), /No turns/);
    assert.equal(
      (await saved()).filter((source) => source.startsWith("item")).length,
      7,
    );
    // Without steps, that is the failure that is reported.
    fail = "items";
    await assert.rejects(check(), /No items/);
    fail = "";
    assert.equal(await check(), true);
    assert.equal(open, 0);
  } finally {
    await f.close();
    await storage.close();
  }
});
