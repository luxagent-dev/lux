// Failures: interrupted downloads lose earlier files; replay duplicates output;
// output from another turn/session/path is copied; credentials leak in downloads;
// summaries carry bytes; ownership or retention is bypassed; oversized files grow
// storage without a bound; copying a run's files reads all of its evidence when
// the turn made no file, or again for every file. Real PostgreSQL, S3 HTTP and
// provider HTTP are used.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { PostgresStore, database } from "../src/postgres.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { migrate } from "../scripts/migrate.ts";
import { AgentsAPI } from "../src/provider.ts";
import { retainGeneratedFiles } from "../src/generated-files.ts";
import { retainNativeArtifacts } from "../src/native-artifacts.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { deleteExpiredEvidence } from "../src/evidence-retention.ts";
import { readEvidence } from "../src/evidence-bucket.ts";

test(
  "generated CSV and binary files survive interrupted transfer and obey private evidence retention",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.toString() });
    const schema = `outputs_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = url.toString();
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database(),
      store = new PostgresStore(`outputs-${randomUUID()}`);
    const sessionId = "sess_files",
      turnId = "turn_files";
    const csv = Buffer.from("name\nAlice\nBob\n"),
      binary = randomBytes(1048576);
    const content = new Map([
      ["csv", csv],
      ["binary", binary],
      ["secret", Buffer.from("do-not-copy-this-secret")],
    ]);
    const artifacts = [
      {
        id: "csv",
        path: "/workspace/outputs/files/customers.csv",
        size_bytes: csv.length,
      },
      {
        id: "binary",
        path: "/workspace/outputs/files/data.bin",
        size_bytes: binary.length,
      },
      {
        id: "secret",
        path: "/workspace/outputs/files/secret.txt",
        size_bytes: content.get("secret")!.length,
      },
      {
        id: "escape",
        path: "/workspace/outputs/files/../outside.csv",
        size_bytes: 4,
      },
      {
        id: "stray",
        path: "/workspace/outputs/other/stray.csv",
        size_bytes: 4,
      },
      {
        id: "big",
        path: "/workspace/outputs/files/too-big.bin",
        size_bytes: 1048577,
      },
      {
        id: "old",
        path: "/workspace/outputs/files/old.csv",
        size_bytes: 4,
        turn_id: "old_turn",
      },
      {
        id: "other",
        path: "/workspace/outputs/files/other.csv",
        size_bytes: 4,
        session_id: "other_session",
      },
    ].map((file) => ({ session_id: sessionId, turn_id: turnId, ...file }));
    let interrupt = true;
    let inventoryRequests = 0;
    const requested: string[] = [];
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      const path = new URL(req.url!, "http://fixture").pathname;
      if (path.endsWith("/artifacts")) {
        inventoryRequests++;
        return res.end(JSON.stringify({ data: artifacts, has_more: false }));
      }
      const id = path.split("/").at(-2)!;
      requested.push(id);
      if (id === "binary" && interrupt) {
        interrupt = false;
        return res
          .writeHead(500)
          .end(
            JSON.stringify({ error: { message: "Interrupted file transfer" } }),
          );
      }
      const bytes = content.get(id);
      if (!bytes) return res.writeHead(404).end();
      res.setHeader("content-length", bytes.length);
      res.end(bytes);
    }).listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const api = new AgentsAPI("sk-test-files");
    api.client.baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const call = (path: string, owner = store.owner) =>
      hostedAPI(new Request(`https://lux.test/api/v1${path}`), owner, {
        id: "test",
        owner,
        scopes: ["read"],
      });
    try {
      await migrate(pool);
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          name: "Files",
          mode: "vanilla",
        }),
      );
      const run = await store.insert("run", {
        agentId: agent.id,
        state: "running",
        phase: "explore",
        sessionId,
        snapshot: { project, agent },
      } as any);
      const copy = () =>
        retainNativeArtifacts(
          store,
          run,
          api,
          turnId,
          ["do-not-copy-this-secret"],
          false,
        );
      await assert.rejects(copy, /Interrupted|500/);
      assert.equal(
        inventoryRequests,
        1,
        "one inventory for the interrupted pass",
      );
      assert.equal(
        (await store.forRun("evidence", run.id, false)).filter(
          (e) => e.kind === "generated_file",
        ).length,
        1,
      );
      await Promise.all([copy(), copy()]);
      assert.equal(inventoryRequests, 3, "concurrent passes each fetch once");
      await copy();
      assert.equal(
        inventoryRequests,
        4,
        "a later pass fetches fresh inventory",
      );
      const files = await (await call(`/runs/${run.id}/files`)).json();
      assert.equal(files.length, 2);
      const rows = await store.forRun("evidence", run.id, false);
      assert.equal(rows.filter((e) => e.kind === "generated_file").length, 2);
      assert(!JSON.stringify(rows).includes(csv.toString("base64")));
      assert(!JSON.stringify(rows).includes(binary.toString("base64")));
      assert(!JSON.stringify(rows).includes("do-not-copy-this-secret"));
      assert(
        !requested.some((id) =>
          ["escape", "stray", "big", "old", "other"].includes(id),
        ),
      );
      for (const file of files) {
        const { id, ...metadata } = file;
        const detail = await call(`/evidence/${id}`);
        assert.equal(detail.status, 200);
        assert.deepEqual((await detail.json()).observation.file, metadata);
        const downloaded = await (
          await call(`/evidence/${file.id}/file`)
        ).json();
        assert.deepEqual(
          Buffer.from(downloaded.contentBase64, "base64"),
          file.name === "customers.csv" ? csv : binary,
        );
        await assert.rejects(
          () => call(`/evidence/${file.id}/file`, "stranger"),
          /not found/,
        );
      }
      await assert.rejects(
        () => call(`/runs/${run.id}/files`, "stranger"),
        /not found/,
      );
      for (let index = 0; index < 5; index++) {
        const id = `part${index}`;
        content.set(id, Buffer.from("x"));
        artifacts.push({
          id,
          path: `/workspace/outputs/files/part-${index}.txt`,
          size_bytes: 1,
          session_id: sessionId,
          turn_id: "turn_more",
        });
      }
      await retainNativeArtifacts(store, run, api, "turn_more", [], false);
      assert.equal(inventoryRequests, 5, "a new turn fetches fresh inventory");
      // Records read from the run while the files of one turn are copied.
      const reads = async (turn: string) => {
        let count = 0;
        const query = store.query.bind(store);
        store.query = async (...args: Parameters<typeof query>) => {
          const result = await query(...args);
          if (/kind='evidence'|related\.data/.test(args[0]))
            count += result.rows.length;
          return result;
        };
        try {
          await retainGeneratedFiles(store, run, api, turn, artifacts, [
            "do-not-copy-this-secret",
          ]);
        } finally {
          store.query = query;
        }
        return count;
      };
      await store.query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT $1,'evidence',id,jsonb_build_object('id',id,'runId',$2::text,'kind','http','phase','explore','action','{}'::jsonb,'observation','{}'::jsonb)
         FROM (SELECT gen_random_uuid() id FROM generate_series(1,300)) steps`,
        [store.owner, run.id],
      );
      assert.equal(await reads("turn_without_files"), 0);
      const copied = await reads(turnId);
      assert(copied <= 10, `Copying files read ${copied} records`);
      await pool.query(
        "DELETE FROM lux_records WHERE owner=$1 AND data->>'kind'='http'",
        [store.owner],
      );
      assert.equal(
        (await (await call(`/runs/${run.id}/files`)).json()).length,
        4,
      );
      assert(!requested.some((id) => ["part2", "part3", "part4"].includes(id)));
      const saved = rows.find((e) => e.kind === "generated_file")! as any;
      await store.update("run", run.id, { state: "stopping" });
      await store.update("run", run.id, { state: "stopped" });
      await store.query(
        "UPDATE lux_records SET data=jsonb_set(data,'{completedAt}',to_jsonb((now()-interval '40 days')::text)) WHERE owner=$1 AND kind='run' AND id=$2",
        [store.owner, run.id],
      );
      assert.deepEqual(await (await call(`/runs/${run.id}/files`)).json(), []);
      await assert.rejects(() => call(`/evidence/${saved.id}/file`), /expired/);
      assert.equal((await deleteExpiredEvidence(10)).deleted, 4);
      await assert.rejects(
        () =>
          readEvidence(
            store.owner,
            run.id,
            saved.id,
            saved.blob.key,
            saved.blob.hash,
          ),
        /expired/,
      );
      await mkdir("test-results/generated-files", { recursive: true });
      await writeFile(
        "test-results/generated-files/receipt.json",
        JSON.stringify(
          {
            passed: true,
            csvRows: 2,
            binaryBytes: binary.length,
            interruptedTransferRecovered: true,
            retentionPasses: 5,
            inventoryRequests,
            concurrentCopiesDeduplicated: true,
            invalidPathsAndOversizeDenied: true,
            secretFileOmitted: true,
            otherAccountDenied: true,
            expiredObjectsDeleted: true,
          },
          null,
          2,
        ),
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
