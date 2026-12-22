// Failures: a long session's trace needs several checks, so a stop or a final
// report waits for the next scheduler tick; steps are saved out of order, so
// the saved cursor skips history; a failed upload saves part of a batch or
// leaves unused objects; a retry or an overlapping check saves a step twice;
// a step longer than one record loses its parts; a secret reaches storage.
// PostgreSQL is real; S3 is a local synthetic endpoint that delays PUTs.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { mkdir, writeFile } from "node:fs/promises";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { AgentsAPI } from "../src/provider.ts";
import { Runner } from "../src/runner.ts";
import { captureSessionTrace } from "../src/traces.ts";

// Production saved one step every 58 ms, mostly waiting for storage.
const UPLOAD_DELAY_MS = 40;
const ITEMS = 350;

test(
  "a long session trace is saved in one check, in order and without copies",
  { timeout: 120000 },
  async () => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    Object.assign(process.env, {
      AWS_REGION: "us-east-1",
      S3_BUCKET: "lux-test",
      AWS_ACCESS_KEY_ID: "local",
      AWS_SECRET_ACCESS_KEY: "local",
      AWS_EC2_METADATA_DISABLED: "true",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    const objects = new Map<string, Buffer>();
    let refuse = "";
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://local");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const key = decodeURIComponent(url.pathname).slice("/lux-test/".length);
      // With CRON_SECRET set, as in CI, Lux also saves scheduling records here.
      // They are not evidence: they are not compressed or counted.
      if (key.startsWith("evidence/__operations__/"))
        return res.writeHead(req.method === "PUT" ? 200 : 404).end();
      if (req.method === "PUT") {
        await new Promise((r) => setTimeout(r, UPLOAD_DELAY_MS));
        if (refuse && gunzipSync(body).includes(refuse))
          return res
            .writeHead(403, { "Content-Type": "application/xml" })
            .end("<Error><Code>AccessDenied</Code></Error>");
        objects.set(key, body);
        return res.writeHead(200, { ETag: '"fixture"' }).end();
      }
      if (req.method === "POST" && url.searchParams.has("delete")) {
        const keys = [...body.toString().matchAll(/<Key>([^<]+)<\/Key>/g)].map(
          (match) => match[1]!,
        );
        for (const key of keys) objects.delete(key);
        return res
          .writeHead(200, { "Content-Type": "application/xml" })
          .end(
            `<DeleteResult>${keys.map((key) => `<Deleted><Key>${key}</Key></Deleted>`).join("")}</DeleteResult>`,
          );
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env.AWS_ENDPOINT_URL_S3 = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const pool = database();
    const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
    try {
      const items = Array.from({ length: ITEMS }, (_, i) => ({
        id: `item-${i}`,
        type: "message",
        role: "assistant",
        turn_id: "turn-1",
        status: "completed",
        content: [
          {
            type: "output_text",
            text:
              i === 120
                ? `long private-test-secret ${"x".repeat(70000)}`
                : `step <${i}> private-test-secret`,
          },
        ],
      }));
      const api = new AgentsAPI("synthetic");
      api.listItems = (async (
        _id: string,
        { after, limit }: { after?: string; limit: number },
      ) => {
        const start = after ? items.findIndex((i) => i.id === after) + 1 : 0;
        return {
          data: items.slice(start, start + limit),
          has_more: start + limit < items.length,
        };
      }) as unknown as AgentsAPI["listItems"];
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
      const start = async () => {
        const project = await store.insert(
          "project",
          projectSchema.parse({
            name: "Trace",
            origin: `https://${randomUUID()}.test`,
          }),
        );
        const agent = await store.insert(
          "agent",
          agentSchema.parse({ projectId: project.id, name: "Trace" }),
        );
        return new Runner(store).startRun(agent.id);
      };
      const saved = async (runId: string) =>
        (await store.forRun("evidence", runId, false)).filter((e) => e.trace);
      const itemIds = async (runId: string) =>
        (await saved(runId)).flatMap((e) => e.trace!.itemId ?? []);
      const expected = items.map((item) => item.id);
      const capture = (run: Awaited<ReturnType<typeof start>>) =>
        captureSessionTrace(store, run, api, session, ["private-test-secret"]);

      let queries = 0;
      const query = store.query.bind(store);
      store.query = (sql, values) => {
        queries++;
        return query(sql, values);
      };
      const run = await start();
      queries = 0;
      const started = performance.now();
      const complete = await capture(run);
      const receipt = {
        items: ITEMS,
        uploadDelayMs: UPLOAD_DELAY_MS,
        savedInFirstCheck: (await itemIds(run.id)).length,
        complete,
        captureMs: Math.round(performance.now() - started),
        storeQueries: queries,
      };
      console.log(JSON.stringify(receipt));
      await mkdir("test-results/trace-batch", { recursive: true });
      await writeFile(
        "test-results/trace-batch/receipt.json",
        JSON.stringify(receipt, null, 2),
      );
      assert.equal(complete, true, "one check saves the whole trace");
      assert.deepEqual(await itemIds(run.id), expected);
      const all = await saved(run.id);
      const long = all.find((e) => e.trace!.itemId === "item-120")!;
      assert.equal(long.trace!.parts?.length, 2);
      for (const part of long.trace!.parts)
        assert(all.some((e) => e.id === part));
      assert.equal(objects.size, all.length, "every record has its object");
      for (const body of objects.values())
        assert(!gunzipSync(body).includes("private-test-secret"));

      // Repeated and overlapping checks save nothing twice.
      assert.equal(await capture(run), true);
      assert.deepEqual(await itemIds(run.id), expected);
      objects.clear();
      const shared = await start();
      await Promise.all([capture(shared), capture(shared)]);
      assert.deepEqual(await itemIds(shared.id), expected);
      assert.equal(objects.size, (await saved(shared.id)).length);

      // One refused upload fails the check. What was saved has no gap, no
      // unused object stays, and the next check continues from there.
      objects.clear();
      const broken = await start();
      refuse = "step <260>";
      await assert.rejects(capture(broken));
      const partial = await itemIds(broken.id);
      assert(partial.length <= 260);
      assert.deepEqual(partial, expected.slice(0, partial.length));
      assert.equal(objects.size, (await saved(broken.id)).length);
      refuse = "";
      assert.equal(await capture(broken), true);
      assert.deepEqual(await itemIds(broken.id), expected);
    } finally {
      await pool.end();
      await new Promise<void>((r) => server.close(() => r()));
      await db.close();
    }
  },
);
