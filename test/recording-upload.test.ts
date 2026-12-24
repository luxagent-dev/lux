// Real PostgreSQL, the real worker API and an in-memory evidence store.
// Failure modes: a reproduction video within the 3 MB limit the browser allows
// is refused on its way to Lux, so the finding has no video; it is saved but
// comes back changed; a request far over the limit is accepted.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { MAX_RECORDING_BYTES } from "../src/finding-reproduction.ts";
import { failure } from "../src/hosted-api.ts";
import { nativeBrowserToken } from "../src/native-browser-access.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { workerAPI } from "../src/worker-api.ts";

test(
  "a recording of the largest allowed size reaches Lux",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const objects = new Map<string, Buffer>();
    const storage = createServer(async (request, response) => {
      const key = request.url!.split("?")[0]!;
      if (request.method === "PUT") {
        const parts: Buffer[] = [];
        for await (const part of request) parts.push(Buffer.from(part));
        objects.set(key, Buffer.concat(parts));
        response.end();
        return;
      }
      const saved = objects.get(key);
      response.statusCode = saved ? 200 : 404;
      response.end(saved);
    });
    await new Promise<void>((done) => storage.listen(0, "127.0.0.1", done));
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `recording_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      APP_ORIGIN: "https://lux.test",
      S3_BUCKET: "fixture",
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "fixture",
      AWS_SECRET_ACCESS_KEY: "fixture",
      AWS_REQUEST_CHECKSUM_CALCULATION: "WHEN_REQUIRED",
      AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${(storage.address() as { port: number }).port}`,
    });
    const pool = database();
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
      storage.closeAllConnections();
      storage.close();
    });
    await migrate(pool);
    const store = new PostgresStore(`clerk:user_${randomUUID()}`);
    const project = await store.insert(
      "project",
      projectSchema.parse({ origin: "https://example.test" }),
    );
    const agent = await store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, mode: "vanilla" }),
    );
    const run = await store.insert("run", {
      agentId: agent.id,
      snapshot: { project, agent },
      state: "running",
      phase: "explore",
      actions: 0,
      verifierSessionIds: [],
      deadline: Date.now() + 600000,
      cleanPasses: 0,
      discoveryVersion: 1,
      sessionId: "session_recording",
      sessionAttempt: randomUUID(),
    });
    const upload = async (data: string) => {
      try {
        return await workerAPI(
          new Request("https://lux.test/api/worker/native-browser", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${nativeBrowserToken(store.owner, run)}`,
            },
            body: JSON.stringify({
              runId: run.id,
              requestId: randomUUID(),
              method: "insert",
              args: [
                "evidence",
                {
                  runId: run.id,
                  phase: "explore",
                  kind: "browser",
                  action: { action: "save_recording" },
                  observation: {
                    url: "https://example.test/",
                    recording: { mediaType: "video/webm", data },
                  },
                  contextId: randomUUID(),
                },
              ],
            }),
          }),
          "native-browser",
        );
      } catch (error) {
        return failure(error);
      }
    };
    const video = randomBytes(MAX_RECORDING_BYTES).toString("base64");
    const response = await upload(video);
    const answer = await response.text();
    assert.equal(response.status, 200, answer.slice(0, 500));
    const id = (JSON.parse(answer) as { value: { id: string } }).value.id;
    const saved = await store.get("evidence", id);
    assert.equal(saved.observation.recording?.data === video, true);

    assert.equal((await upload("A".repeat(5_000_000))).status, 413);

    await mkdir("test-results/recording-upload", { recursive: true });
    await writeFile(
      "test-results/recording-upload/receipt.json",
      JSON.stringify(
        {
          passed: true,
          recordingBytes: MAX_RECORDING_BYTES,
          sentCharacters: video.length,
        },
        null,
        2,
      ),
    );
  },
);
