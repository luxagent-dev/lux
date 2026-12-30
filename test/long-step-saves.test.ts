// Failures: a long step saves its parts one after another, each with its own
// upload and account lock; parts come back out of order, missing or from another
// step; a failed upload leaves parts or files behind; a check that is repeated
// saves a part twice, or can't use the parts saved before it stopped; a secret
// reaches storage; steps around the long one change order.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { performanceDatabase } from "./performance-database.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { AgentsAPI } from "../src/provider.ts";
import { Runner } from "../src/runner.ts";
import { captureSessionTrace } from "../src/traces.ts";

test("a long step saves its parts together", { timeout: 120000 }, async (t) => {
  const db = await performanceDatabase();
  const storage = await enterpriseStorage();
  process.env.DATABASE_URL = db.url;
  process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  // With this set, every database write also saves a time to storage.
  delete process.env.CRON_SECRET;
  const pool = database();
  const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
  const long = `private-test-secret ${Array.from({ length: 35000 }, (_, i) => `line ${i}`).join(" ")}`;
  const texts = ["before", long, "after"];
  const items = texts.map((text, index) => ({
    id: `item-${index}`,
    type: "message",
    role: "assistant",
    turn_id: "turn-1",
    status: "completed",
    content: [{ type: "output_text", text }],
  }));
  const api = new AgentsAPI("sk-test-offline");
  api.listItems = (async (_id: string, { after }: { after?: string }) => ({
    data: items.slice(
      after ? items.findIndex((item) => item.id === after) + 1 : 0,
    ),
    has_more: false,
  })) as unknown as AgentsAPI["listItems"];
  api.listTurns = (async () => ({
    data: [
      {
        id: "turn-1",
        status: "completed",
        created_at: 1,
        started_at: 1,
        completed_at: 2,
      },
    ],
    has_more: false,
  })) as unknown as AgentsAPI["listTurns"];
  const session = {
    id: "session-1",
    status: "idle",
    created_at: 1,
    usage: null,
  } as Awaited<ReturnType<AgentsAPI["retrieve"]>>;
  let open = 0,
    most = 0,
    uploads = 0,
    refuse = 0,
    locks = 0;
  try {
    const project = await store.insert(
      "project",
      projectSchema.parse({ name: "Shop", origin: "https://shop.test" }),
    );
    const agent = await store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, name: "Tester" }),
    );
    const send = S3Client.prototype.send;
    t.mock.method(S3Client.prototype, "send", async function (
      this: S3Client,
      ...args: Parameters<typeof send>
    ) {
      if (args[0].constructor.name !== "PutObjectCommand")
        return send.apply(this, args);
      most = Math.max(most, ++open);
      const number = ++uploads;
      try {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (number === refuse) throw new Error("Storage is down.");
        return await (send.apply(this, args) as unknown as Promise<unknown>);
      } finally {
        open--;
      }
    } as typeof send);
    const transaction = PostgresStore.prototype.transaction;
    t.mock.method(PostgresStore.prototype, "transaction", function (
      this: PostgresStore,
      ...args: Parameters<typeof transaction>
    ) {
      locks++;
      return transaction.apply(this, args);
    } as typeof transaction);
    const capture = (run: Awaited<ReturnType<Runner["startRun"]>>) => {
      open = most = uploads = locks = 0;
      return captureSessionTrace(store, run, api, session, [
        "private-test-secret",
      ]);
    };
    const start = async (state: "completed" | "running" = "completed") => {
      const run = await new Runner(store).startRun(agent.id);
      await store.update("run", run.id, { state });
      return run;
    };
    const saved = async (runId: string) =>
      (await store.forRun("evidence", runId, false)).filter(
        (item) => item.trace,
      );
    const check = async (runId: string) => {
      const records = await saved(runId);
      const parts = records.filter((item) => item.trace!.fragmentOf);
      assert.equal(
        new Set(records.map((item) => item.trace!.source)).size,
        records.length,
        "a step was saved twice",
      );
      const steps = records.filter((item) => item.trace!.itemId);
      assert.deepEqual(
        steps.map((item) => item.trace!.itemId),
        items.map((item) => item.id),
      );
      assert.deepEqual(
        steps[1]!.trace!.parts,
        parts
          .toSorted(
            (a, b) =>
              Number(a.trace!.source.split(":").at(-1)) -
              Number(b.trace!.source.split(":").at(-1)),
          )
          .map((item) => item.id),
      );
      const whole = String(
        (await store.get("evidence", steps[1]!.id)).observation.body,
      );
      assert(whole.includes("line 0 ") && whole.includes("line 34999"));
      assert(!whole.includes("private-test-secret"));
      assert.equal(whole.length > 300000, true);
      return parts.length;
    };

    const run = await start();
    await capture(run);
    const parts = await check(run.id);
    assert(parts >= 10);
    assert(most >= 8 && most <= 10, `${most} parts uploaded at once`);
    assert(locks <= 6, `the account was locked ${locks} times`);
    const objects = storage.objects.size;
    await capture(run);
    assert.equal(await check(run.id), parts);
    assert.equal(storage.objects.size, objects);

    // One part can't be uploaded: no part stays, and the next check saves all.
    const failed = await start();
    const before = storage.objects.size;
    refuse = 6;
    await assert.rejects(capture(failed), /Storage is down/);
    refuse = 0;
    assert.equal(
      (await saved(failed.id)).filter((item) => item.trace!.fragmentOf).length,
      0,
    );
    assert(storage.objects.size <= before + 2, "unused uploads were kept");
    await capture(failed);
    assert.equal(await check(failed.id), parts);

    // An earlier check saved some of the parts, but not the step.
    const partial = await start();
    const other = (await saved(run.id)).filter(
      (item) => item.trace!.fragmentOf,
    );
    const kept: string[] = [];
    for (const { id } of other.slice(0, 3)) {
      const { observation, trace, ...part } = await store.get("evidence", id);
      kept.push(
        (
          await store.insert("evidence", {
            runId: partial.id,
            phase: part.phase,
            kind: "trace",
            contextId: partial.id,
            action: part.action,
            observation,
            trace: {
              ...trace!,
              traceId: partial.id.replaceAll("-", ""),
            },
          })
        ).id,
      );
    }
    await capture(partial);
    assert.equal(await check(partial.id), parts);
    const ids = (await saved(partial.id)).map((item) => item.id);
    assert(kept.every((id) => ids.includes(id)));
  } finally {
    t.mock.restoreAll();
    await storage.close();
    await pool.end();
    await db.close();
  }
});
