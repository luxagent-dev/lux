// Failures: a report downloads its pictures one after another; saving which ones
// to show holds the workspace while they download; pictures come out of order;
// too many download at once; a record of another run, or of the wrong kind, is
// accepted; a missing or damaged picture is ignored.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { findingReport, saveAttachments } from "../src/finding-report.ts";

test(
  "a report downloads its pictures together",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    const storage = await enterpriseStorage();
    process.env.DATABASE_URL = db.url;
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    // With this set, every database write also saves a time to storage.
    delete process.env.CRON_SECRET;
    const pool = database();
    const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
    const projectId = randomUUID();
    const save = async (kind: string, data: Record<string, unknown>) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [
          store.owner,
          kind,
          id,
          { id, createdAt: new Date().toISOString(), ...data },
        ],
      );
      return id;
    };
    const addRun = () =>
      save("run", {
        state: "running",
        snapshot: { project: { id: projectId }, agent: {} },
      });
    const image = (index: number) =>
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, index, 0xff, 0xd9]).toString(
        "base64",
      );
    const picture = async (runId: string, index: number) =>
      (
        await store.insert("evidence", {
          runId,
          kind: "browser",
          phase: "explore",
          contextId: randomUUID(),
          action: { action: "screenshot" },
          observation: {
            url: "https://shop.test/",
            screenshot: {
              mediaType: "image/jpeg",
              data: image(index),
            },
          },
        })
      ).id;
    try {
      const run = await addRun();
      const pictures: string[] = [];
      for (let index = 0; index < 10; index++)
        pictures.push(await picture(run, index));
      const finding = await save("finding", {
        runId: run,
        projectId,
        status: "confirmed",
        title: "Cart total is wrong",
        severity: "high",
        surface: "https://shop.test/",
        steps: ["Open the cart"],
        evidenceIds: pictures,
        fingerprint: randomUUID(),
      });
      const choose = (ids: string[], kind = "screenshot") =>
        saveAttachments(store, finding, {
          attachments: ids.map((evidenceId) => ({ evidenceId, kind })),
        });

      let open = 0,
        most = 0,
        held = 0;
      const send = S3Client.prototype.send;
      t.mock.method(S3Client.prototype, "send", async function (
        this: S3Client,
        ...args: Parameters<typeof send>
      ) {
        most = Math.max(most, ++open);
        held += Number(
          (
            await db.pool.query(
              "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND application_name=current_setting('application_name') AND pid<>pg_backend_pid() AND state='idle in transaction'",
            )
          ).rows[0].n,
        );
        try {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return await (send.apply(this, args) as unknown as Promise<unknown>);
        } finally {
          open--;
        }
      } as typeof send);

      await choose(pictures);
      assert(most > 2 && most <= 8, `${most} pictures downloaded at once`);
      assert.equal(held, 0, "no transaction waits for a download");
      most = 0;
      const report = await findingReport(store, finding);
      assert(most > 2 && most <= 8, `${most} pictures downloaded at once`);
      assert.deepEqual(
        report.attachments.map((item) => [
          item.evidenceId,
          "data" in item && item.data,
        ]),
        pictures.map((id, index) => [id, image(index)]),
      );

      const other = await picture(await addRun(), 20);
      await assert.rejects(choose([pictures[0]!, other]), /outside/);
      await assert.rejects(choose([randomUUID()]), { status: 404 });
      await assert.rejects(choose([pictures[0]!], "network"), /HTTP/);
      // The first problem in the list is the one reported.
      await assert.rejects(choose([other, randomUUID()]), /outside/);
      const saved = (await store.get("finding", finding)).reportAttachments!;
      assert.deepEqual(
        saved.map((item) => item.evidenceId),
        pictures,
      );
      const key = [...storage.objects.keys()].find((name) =>
        name.includes(pictures[3]!),
      )!;
      storage.objects.delete(key);
      await assert.rejects(findingReport(store, finding));
    } finally {
      t.mock.restoreAll();
      await storage.close();
      await pool.end();
      await db.close();
    }
  },
);
