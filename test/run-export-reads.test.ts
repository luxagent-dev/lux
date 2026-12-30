// Failures: an export page downloads its records one after another; records come
// out of order or without their full content; a page downloads pictures that
// don't fit in it; following the cursor skips or repeats a record; a missing
// record is left out; a record of another run is exported.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { runDataExport } from "../src/run-data-export.ts";

test(
  "an export page downloads its records together",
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
    const addRun = async () => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [
          store.owner,
          id,
          {
            id,
            createdAt: new Date().toISOString(),
            state: "running",
            snapshot: { project: {}, agent: {} },
          },
        ],
      );
      return id;
    };
    const save = async (runId: string, index: number, picture = 0) =>
      (
        await store.insert("evidence", {
          runId,
          kind: "browser",
          phase: "explore",
          contextId: randomUUID(),
          action: { action: "screenshot", index },
          observation: {
            url: "https://shop.test/",
            body: `${index} ${"x".repeat(9000)}`,
            ...(picture
              ? {
                  screenshot: {
                    mediaType: "image/jpeg",
                    data: `/9j/${"A".repeat(picture)}`,
                  },
                }
              : {}),
          },
        })
      ).id;
    let open = 0,
      most = 0,
      downloads = 0;
    const send = S3Client.prototype.send;
    const page = async (runId: string, cursor = "0") => {
      open = most = downloads = 0;
      const response = (await runDataExport(
        new Request(
          `https://lux.test/api/runs/${runId}/export?format=ndjson&cursor=${cursor}`,
        ),
        store,
        runId,
      ))!;
      return {
        next: response.headers.get("x-lux-next-cursor"),
        records: (await response.text())
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      };
    };
    const whole = async (runId: string) => {
      const records = [];
      let cursor: string | null = "0";
      while (cursor) {
        const result: Awaited<ReturnType<typeof page>> = await page(
          runId,
          cursor,
        );
        records.push(...result.records);
        cursor = result.next;
      }
      return records.filter((record) => record.kind === "evidence");
    };
    try {
      const run = await addRun();
      const ids: string[] = [];
      for (let index = 0; index < 12; index++) {
        ids.push(await save(run, index));
        if (index === 5) await save(await addRun(), 99);
      }
      t.mock.method(S3Client.prototype, "send", async function (
        this: S3Client,
        ...args: Parameters<typeof send>
      ) {
        downloads++;
        most = Math.max(most, ++open);
        try {
          // Hold each download until four are open, or a slow machine could
          // finish the first before the last starts.
          for (let wait = 0; most < 4 && wait < 100; wait++)
            await new Promise((resolve) => setTimeout(resolve, 10));
          await new Promise((resolve) => setTimeout(resolve, 20));
          return await (send.apply(this, args) as unknown as Promise<unknown>);
        } finally {
          open--;
        }
      } as typeof send);
      const first = await page(run);
      assert.equal(first.records.length, 5);
      assert.equal(most, 4, "the run itself is not a download");
      const saved = await whole(run);
      assert.deepEqual(
        saved.map((record) => record.data.id),
        ids,
      );
      assert(
        saved.every(
          (record, index) =>
            record.data.observation.body === `${index} ${"x".repeat(9000)}`,
        ),
      );

      // Two of these fill a page, so the rest are not downloaded with it.
      t.mock.restoreAll();
      const pictures = await addRun();
      const big: string[] = [];
      for (let index = 0; index < 4; index++)
        big.push(await save(pictures, index, 2_000_000));
      t.mock.method(S3Client.prototype, "send", async function (
        this: S3Client,
        ...args: Parameters<typeof send>
      ) {
        downloads++;
        return send.apply(this, args);
      } as typeof send);
      assert.equal((await page(pictures)).records.length, 3);
      assert(downloads <= 3, `${downloads} pictures downloaded for a page`);
      assert.deepEqual(
        (await whole(pictures)).map((record) => record.data.id),
        big,
      );

      const key = [...storage.objects.keys()].find((name) =>
        name.includes(ids[2]!),
      )!;
      storage.objects.delete(key);
      await assert.rejects(page(run));
    } finally {
      t.mock.restoreAll();
      await storage.close();
      await pool.end();
      await db.close();
    }
  },
);
