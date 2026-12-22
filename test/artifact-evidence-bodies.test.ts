// Failures: one pass downloads source evidence for every artifact; shared or
// empty bodies are fetched twice; recording paths or links disappear; a stale
// finding overwrites another writer's links; caches survive passes or failures;
// ownership or S3 integrity checks are bypassed; each file waits for the one
// before it; every file downloads at once; files are saved out of order; a failed
// download loses the files before it, or a retry copies them again. PostgreSQL and both SDKs are
// real; provider and S3 HTTP endpoints are local synthetic fixtures.
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { database, PostgresStore } from "../src/postgres.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { migrate } from "../scripts/migrate.ts";
import { AgentsAPI } from "../src/provider.ts";
import { retainNativeArtifacts } from "../src/native-artifacts.ts";

test(
  "artifact retention reads each evidence body once per pass and preserves recording and finding links",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.toString() });
    const schema = `artifact_bodies_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = url.toString();
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database(),
      store = new PostgresStore(`bodies-${randomUUID()}`, pool);
    const objects = new Map<string, Buffer>(),
      gets = new Map<string, number>();
    const paths = Array.from(
      { length: 5 },
      (_, i) => `/workspace/outputs/file-${i}.${i === 4 ? "webm" : "txt"}`,
    );
    let turnId = "turn",
      artifactCount = 5,
      corruptPath = "";
    let beforeDownload: (() => Promise<void>) | undefined;
    // Many files from a provider that takes a while to answer each download.
    const many = Array.from(
      { length: 15 },
      (_, i) => `/workspace/outputs/shot-${String(i).padStart(2, "0")}.txt`,
    );
    const downloads: string[] = [];
    let active = 0,
      mostActive = 0,
      failing = "";
    const serverErrors: string[] = [];
    const server = createServer(async (req, res) => {
      try {
        const path = new URL(req.url!, "http://fixture").pathname;
        if (path.startsWith("/provider/")) {
          if (path.endsWith("/artifacts")) {
            res.setHeader("content-type", "application/json");
            return res.end(
              JSON.stringify({
                data: (turnId === "many"
                  ? many
                  : paths.slice(0, artifactCount)
                ).map((file, i) => ({
                  id: `${turnId}-${i}`,
                  path: file,
                  session_id: "session",
                  turn_id: turnId,
                  size_bytes: 4,
                })),
                has_more: false,
              }),
            );
          }
          assert(path.endsWith("/content"));
          const hook = beforeDownload;
          beforeDownload = undefined;
          await hook?.();
          if (turnId === "many") {
            const id = path.split("/").at(-2)!;
            downloads.push(id);
            mostActive = Math.max(mostActive, ++active);
            // Later files answer first, so arrival order is not file order.
            await new Promise((done) =>
              setTimeout(done, 150 - Number(id.split("-")[1]) * 3),
            );
            active--;
            if (id === failing) return res.writeHead(404).end("{}");
          }
          return res.end("test");
        }
        if (req.method === "PUT") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          objects.set(path, Buffer.concat(chunks));
          return res.writeHead(200, { ETag: '"fixture"' }).end();
        }
        assert.equal(req.method, "GET");
        gets.set(path, (gets.get(path) || 0) + 1);
        const body =
          path === corruptPath ? Buffer.from("corrupt") : objects.get(path);
        assert(body, "read an existing private evidence object");
        return res.writeHead(200, { "content-length": body.length }).end(body);
      } catch (error) {
        serverErrors.push(String(error));
        res.writeHead(500).end();
      }
    }).listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    Object.assign(process.env, {
      AWS_ENDPOINT_URL_S3: origin,
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "local-fixture",
      AWS_SECRET_ACCESS_KEY: "local-fixture",
      S3_BUCKET: "lux-test",
    });
    const api = new AgentsAPI("synthetic-test-key");
    api.client.baseURL = `${origin}/provider`;
    try {
      await migrate(pool);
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
        state: "running",
        phase: "explore",
        sessionId: "session",
        snapshot: { project, agent },
      } as any);
      const source = await store.insert("evidence", {
        runId: run.id,
        phase: "explore",
        kind: "browser",
        contextId: "session",
        action: { action: "Saved source" },
        observation: { body: paths.join("\n") },
      });
      const empty = await store.insert("evidence", {
        runId: run.id,
        phase: "explore",
        kind: "browser",
        contextId: "session",
        action: { action: "Empty source" },
        observation: { body: "" },
      });
      const sourcePath = [...objects.keys()].find((path) =>
        path.endsWith(`/${source.id}.json`),
      )!;
      const emptyPath = [...objects.keys()].find((path) =>
        path.endsWith(`/${empty.id}.json`),
      )!;
      assert(sourcePath && emptyPath);
      const findingData = {
        projectId: project.id,
        runId: run.id,
        title: "Synthetic finding",
        surface: project.origin,
        expected: "Expected",
        actual: "Actual",
        basis: "Test fixture",
        steps: "Synthetic steps",
        evidenceIds: [source.id],
        fingerprint: randomUUID(),
        severity: "medium" as const,
        status: "candidate" as const,
      };
      const finding = await store.insert("finding", findingData);
      const otherWriter = new PostgresStore(store.owner, pool);
      beforeDownload = async () => {
        const current = await otherWriter.get("finding", finding.id);
        await otherWriter.update("finding", finding.id, {
          evidenceIds: [...current.evidenceIds, empty.id],
        });
      };
      const retain = () =>
        retainNativeArtifacts(store, run, api, turnId, [], false);
      await retain();
      const firstReads = gets.get(sourcePath);
      const saved = (await store.forRun("evidence", run.id, false)).filter(
        (e) => e.kind === "agent_artifact",
      );
      assert.equal(saved.length, 5);
      const linked = await store.get("finding", finding.id);
      assert(saved.every((e) => linked.evidenceIds.includes(e.id)));
      assert(
        linked.evidenceIds.includes(empty.id),
        "a link added during download survives all artifact updates",
      );
      for (const item of saved) {
        const full = await store.get("evidence", item.id);
        if (item.action.path === paths[4]) {
          assert.equal(full.observation.recording?.mediaType, "video/webm");
          assert.equal(
            Buffer.from(full.observation.recording.data, "base64").toString(),
            "test",
          );
        } else assert.equal(full.observation.body, "test");
      }
      assert.equal(
        firstReads,
        1,
        "one S3 GET for the source body across all five artifacts",
      );
      const stranger = new PostgresStore("stranger", pool);
      await assert.rejects(
        () => stranger.get("evidence", source.id),
        /not found/,
      );
      assert.equal(
        gets.get(sourcePath),
        firstReads,
        "ownership is checked before S3 access",
      );
      const second = await store.insert("finding", {
        ...findingData,
        fingerprint: randomUUID(),
        evidenceIds: [source.id, empty.id],
      });
      turnId = "next";
      artifactCount = 1;
      const beforeEmpty = gets.get(emptyPath) || 0;
      await retain();
      assert.equal(
        gets.get(sourcePath),
        firstReads + 1,
        "a later pass reads fresh evidence once even when findings share it",
      );
      assert.equal(
        gets.get(emptyPath),
        beforeEmpty + 1,
        "empty evidence bodies are also reused",
      );
      const nextArtifact = (await store.forRun("evidence", run.id, false)).find(
        (e) => e.observation.artifactId === "next-0",
      )!;
      assert(
        (await store.get("finding", finding.id)).evidenceIds.includes(
          nextArtifact.id,
        ),
      );
      assert(
        (await store.get("finding", second.id)).evidenceIds.includes(
          nextArtifact.id,
        ),
      );
      turnId = "retry";
      corruptPath = sourcePath;
      const beforeFailure = gets.get(sourcePath)!;
      await assert.rejects(retain, /Evidence integrity check failed/);
      corruptPath = "";
      assert.equal(gets.get(sourcePath), beforeFailure + 1);
      await retain();
      assert.equal(
        gets.get(sourcePath),
        beforeFailure + 2,
        "failed reads do not survive into a retry",
      );
      assert(
        (await store.forRun("evidence", run.id, false)).some(
          (e) => e.observation.artifactId === "retry-0",
        ),
      );
      turnId = "many";
      failing = "many-7";
      const copied = async () =>
        (await store.forRun("evidence", run.id, false))
          .filter((e) => String(e.observation.artifactId).startsWith("many-"))
          .map((e) => e.observation.artifactId);
      const ids = many.map((_, i) => `many-${i}`);
      await assert.rejects(retain);
      assert.deepEqual(await copied(), ids.slice(0, 7), "earlier files stay");
      failing = "";
      downloads.length = 0;
      const startedAt = Date.now();
      await retain();
      const remainingMs = Date.now() - startedAt;
      assert.deepEqual(await copied(), ids, "files keep their order");
      assert.deepEqual(downloads.toSorted(), ids.slice(7).toSorted());
      assert(mostActive > 1, "downloads overlap");
      assert(mostActive <= 5, "downloads are bounded");
      assert.deepEqual(serverErrors, []);
      await mkdir("test-results/artifact-evidence-bodies", { recursive: true });
      await writeFile(
        "test-results/artifact-evidence-bodies/receipt.json",
        JSON.stringify(
          {
            command:
              "LUX_TEST_DATABASE_URL=<disposable PostgreSQL URL> node --import ./test/offline-openai.ts --test test/artifact-evidence-bodies.test.ts",
            environment:
              "real PostgreSQL and SDKs; local synthetic S3/provider HTTP; no paid requests",
            sourceEvidenceRecords: 1,
            artifactsRetained: saved.length,
            sourceS3Gets: firstReads,
            allArtifactLinksPreserved: true,
            recordingBytesPreserved: true,
            concurrentLinkPreserved: true,
            sharedAndEmptyBodiesReused: true,
            laterPassFresh: true,
            integrityFailureRecovered: true,
            foreignOwnerDenied: true,
            slowProvider: {
              files: 8,
              downloadMs: "108 to 129 each",
              mostAtOnce: mostActive,
              copiedInMs: remainingMs,
            },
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
