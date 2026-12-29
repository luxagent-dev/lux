// Failure modes: recording reads unrelated blobs; cached evidence escapes its
// report; scoped history loses duplicate/fix results; notifications leak another
// workspace or recipient; parallel fragments reorder content or skip integrity.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { putEvidence } from "../src/evidence-bucket.ts";
import { saveTrace, traceStep } from "../src/traces.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { saveAutonomousFindings } from "../src/autonomous-findings.ts";
import { listFindingQueue, updateFindingQueue } from "../src/finding-queue.ts";

test(
  "hosted reads stay scoped and avoid repeated blob transfers",
  {
    skip: !process.env.LUX_TEST_DATABASE_URL,
  },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `reads_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "local-test",
      AWS_SECRET_ACCESS_KEY: "local-test",
      S3_BUCKET: "lux-test",
      APP_ORIGIN: "https://lux.test",
    });
    const blobs = new Map<string, Buffer>();
    const downloads: string[] = [];
    let concurrent = 0,
      peak = 0,
      delay = false;
    const server = createServer(async (request, response) => {
      const path = new URL(request.url!, "http://localhost").pathname;
      if (request.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        blobs.set(path, Buffer.concat(chunks));
        response.writeHead(200).end();
        return;
      }
      assert.equal(request.method, "GET");
      downloads.push(path.split("/").at(-1)!);
      concurrent++;
      peak = Math.max(peak, concurrent);
      if (delay) await new Promise((resolve) => setTimeout(resolve, 15));
      const body = blobs.get(path);
      concurrent--;
      if (!body) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "Content-Length": body.length });
      response.end(body);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    assert(address && typeof address !== "string");
    process.env.AWS_ENDPOINT_URL_S3 = `http://127.0.0.1:${address.port}`;
    const pool = database();
    t.after(async () => {
      await pool.end();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    await migrate(pool);
    const reader = `user_${randomUUID().replaceAll("-", "")}`;
    const owner = `clerk:${reader}`;
    const store = new PostgresStore(owner);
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
      state: "completed",
      phase: "explore",
      actions: 0,
      verifierSessionIds: [],
      deadline: Date.now(),
      cleanPasses: 0,
      discoveryVersion: 1,
    });
    const observation = await store.insert("evidence", {
      runId: run.id,
      phase: "explore",
      kind: "http",
      contextId: run.id,
      action: { method: "GET" },
      observation: {
        url: "https://example.test/checkout",
        status: 500,
        body: "error",
      },
    });
    const recording = await store.insert("evidence", {
      runId: run.id,
      phase: "explore",
      kind: "agent_artifact",
      contextId: run.id,
      action: { action: "Saved recording" },
      observation: {
        recording: {
          mediaType: "video/mp4",
          data: Buffer.from("synthetic-recording").toString("base64"),
        },
      },
    });
    const finding = await store.insert("finding", {
      projectId: project.id,
      runId: run.id,
      title: "Checkout fails",
      severity: "high",
      status: "confirmed",
      surface: "https://example.test/checkout",
      expected: "Loads",
      actual: "Error",
      steps: "Open checkout",
      basis: "Public checkout",
      evidenceIds: [observation.id, recording.id],
      fingerprint: randomUUID(),
    });
    const api = (path: string, headers?: HeadersInit) =>
      hostedAPI(
        new Request(`https://lux.test/api/v1${path}`, { headers }),
        owner,
        { id: "test", owner, scopes: ["read"] },
        store,
      );
    const receipt: Record<string, unknown> = {};

    await t.test(
      "reports without attachments skip evidence reads",
      async () => {
        const forRun = t.mock.method(PostgresStore.prototype, "forRun", () => {
          throw new Error("Report read evidence without attachments");
        });
        try {
          const response = await api(`/findings/${finding.id}/report`);
          assert.equal(response.status, 200);
          assert.deepEqual((await response.json()).attachments, []);
          receipt.emptyReportEvidenceReads = 0;
        } finally {
          forRun.mock.restore();
        }
      },
    );

    // Batch failures: secrets cross runs/accounts, duplicates overwrite saved
    // ciphertext, encryption context changes, or N inserts retain N round trips.
    await t.test(
      "trace secrets use one owned, replay-safe insert",
      async () => {
        const query = PostgresStore.prototype.query;
        let inserts = 0;
        const tracking = t.mock.method(
          PostgresStore.prototype,
          "query",
          function (this: PostgresStore, sql: string, values: unknown[] = []) {
            if (/INSERT INTO lux_trace_secrets/i.test(sql)) inserts++;
            return query.call(this, sql, values);
          },
        );
        try {
          await store.rememberTraceSecrets(run.id, [
            "first",
            "second",
            "first",
          ]);
          assert.equal(inserts, 1);
          const original = await query.call(
            store,
            "SELECT hash,value FROM lux_trace_secrets WHERE owner=$1 AND run_id=$2 ORDER BY hash",
            [owner, run.id],
          );
          assert.equal(original.rows.length, 2);
          await store.rememberTraceSecrets(run.id, ["second", "first"]);
          assert.deepEqual(
            (
              await query.call(
                store,
                "SELECT hash,value FROM lux_trace_secrets WHERE owner=$1 AND run_id=$2 ORDER BY hash",
                [owner, run.id],
              )
            ).rows,
            original.rows,
          );
          await store.rememberTraceSecrets(run.id, []);
          assert.equal(inserts, 2);
          receipt.secretInsertQueriesPerBatch = 1;
        } finally {
          tracking.mock.restore();
        }
      },
    );

    await t.test(
      "recording ranges download only linked recording evidence",
      async () => {
        downloads.length = 0;
        const response = await api(`/findings/${finding.id}/recording`, {
          range: "bytes=0-3",
        });
        assert.equal(response.status, 206);
        assert.equal(await response.text(), "synt");
        assert.deepEqual(downloads, [`${recording.id}.json`]);
        receipt.recordingDownloads = downloads.length;
        await assert.rejects(
          hostedAPI(
            new Request(
              `https://lux.test/api/v1/findings/${finding.id}/recording`,
            ),
            "clerk:outsider",
          ),
          /not found/i,
        );
      },
    );

    // Failures: reading one evidence record sends its screenshot bytes again;
    // a client cannot tell that a screenshot exists; the API or MCP tool loses
    // the image; finding report attachments lose their screenshot.
    await t.test(
      "evidence records leave screenshot bytes to the image endpoint",
      async () => {
        const image = Buffer.concat([
          Buffer.from("ffd8ffe0", "hex"),
          randomBytes(30_000),
        ]);
        const shot = await store.insert("evidence", {
          runId: run.id,
          phase: "explore",
          kind: "browser",
          contextId: run.id,
          action: { action: "screenshot" },
          observation: {
            url: "https://example.test/checkout",
            caption: "Checkout error",
            screenshot: {
              mediaType: "image/jpeg",
              data: image.toString("base64"),
            },
          },
        });
        const response = await api(`/evidence/${shot.id}`);
        assert.equal(response.status, 200);
        const text = await response.text();
        const record = JSON.parse(text);
        assert.equal(record.id, shot.id);
        assert.equal(record.observation.screenshot, undefined);
        assert.equal(record.observation.hasScreenshot, true);
        assert.equal(record.observation.screenshotBytes, image.length);
        assert.equal(record.observation.caption, "Checkout error");
        assert(text.length < 2_000, `Evidence JSON has ${text.length} bytes`);

        const tool = await callCustomerTool(
          "lux_get_evidence_by_id",
          { id: shot.id },
          { id: "test", owner, scopes: ["read"] },
        );
        assert.equal(tool.isError, false, JSON.stringify(tool.content));
        const toolText = (tool.content[0] as { text: string }).text;
        assert(!toolText.includes(image.toString("base64").slice(0, 100)));
        assert.equal(
          JSON.parse(toolText).result.observation.hasScreenshot,
          true,
        );
        const picture = await callCustomerTool(
          "lux_get_evidence_by_id_screenshot",
          { id: shot.id },
          { id: "test", owner, scopes: ["read"] },
        );
        assert.deepEqual(picture.content[0], {
          type: "image",
          mimeType: "image/jpeg",
          data: image.toString("base64"),
        });

        const attachments = await hostedAPI(
          new Request(
            `https://lux.test/api/v1/findings/${finding.id}/attachments`,
            {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                attachments: [{ evidenceId: shot.id, kind: "screenshot" }],
              }),
            },
          ),
          owner,
          { id: "test", owner, scopes: ["write"] },
          store,
        );
        assert.equal(attachments.status, 200);
        const report = await (
          await api(`/findings/${finding.id}/report`)
        ).json();
        assert.equal(report.attachments[0].data, image.toString("base64"));
        receipt.evidenceRecord = {
          imageBytes: image.length,
          recordBytes: text.length,
        };
      },
    );

    await t.test("one finding edit resolves only its family", async () => {
      const mock = t.mock.method(store, "list", () => {
        throw new Error("Unbounded history read");
      });
      try {
        await updateFindingQueue(store, finding.id, reader, {
          priority: "urgent",
        });
        assert.equal(
          (await store.get("finding", finding.id)).priority,
          "urgent",
        );
        await assert.rejects(
          updateFindingQueue(store, finding.id, reader, { state: "fixed" }),
          /successful fix check/i,
        );
      } finally {
        mock.mock.restore();
      }
    });

    await t.test(
      "queue occurrence counts include every family member",
      async () => {
        await store.insert("finding", {
          ...finding,
          duplicateOf: finding.id,
          status: "duplicate",
          title: "Again",
        });
        const queue = await listFindingQueue(store);
        assert.equal(
          queue.items.find((item) => item.id === finding.id)?.observationCount,
          2,
        );
      },
    );

    await t.test(
      "report references share a download only within one report",
      async () => {
        const bug = {
          title: "Checkout fails",
          severity: "medium",
          surface: "https://example.test/checkout",
          impact: "Cannot buy",
          expected: "Loads",
          actual: "Error",
          steps: "Open checkout",
          suggestedFix: "Repair checkout",
          evidence: "HTTP 500",
          evidenceIds: [observation.id, observation.id],
        };
        downloads.length = 0;
        const report = JSON.stringify({
          findings: [bug, { ...bug, title: "Checkout still fails" }],
          blockers: [],
        });
        await saveAutonomousFindings(store, run, report, []);
        assert.equal(downloads.length, 1);
        await saveAutonomousFindings(store, run, report, []);
        assert.equal(downloads.length, 2);
        await assert.rejects(
          saveAutonomousFindings(
            store,
            run,
            JSON.stringify({
              findings: [{ ...bug, surface: "https://example.test/other" }],
              blockers: [],
            }),
            [],
          ),
          /different target/i,
        );
        receipt.sharedReferenceDownloads = 1;
      },
    );

    await t.test(
      "notification feed has one globally bounded authorized query",
      async () => {
        const shared = `clerk:user_${randomUUID().replaceAll("-", "")}`;
        const excluded = `clerk:user_${randomUUID().replaceAll("-", "")}`;
        await store.query(
          "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,'reader@example.test','member')",
          [shared, reader],
        );
        for (const workspace of [shared, excluded]) {
          await store.query(
            "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
            [workspace, finding.id, JSON.stringify(finding)],
          );
        }
        for (const workspace of [owner, shared, excluded]) {
          await store.query(
            `INSERT INTO lux_finding_notifications(owner,id,recipient_user_id,finding_id,actor_user_id,kind,created_at)
        SELECT $1,gen_random_uuid(),$2,$3,'actor','updated',now()-i*interval '1 second' FROM generate_series(1,105) i`,
            [workspace, reader, finding.id],
          );
        }
        const query = PostgresStore.prototype.query;
        const statements: string[] = [];
        const mock = t.mock.method(
          PostgresStore.prototype,
          "query",
          function (this: PostgresStore, sql: string, values: unknown[] = []) {
            if (sql.includes("FROM lux_finding_notifications n"))
              statements.push(sql);
            return query.call(this, sql, values);
          },
        );
        try {
          const items = await (await api("/findings/notifications")).json();
          assert.equal(items.length, 100);
          assert(
            items.every((item: { workspaceOwner: string }) =>
              [owner, shared].includes(item.workspaceOwner),
            ),
          );
          assert.equal(statements.length, 1);
          receipt.notificationQueries = statements.length;
        } finally {
          mock.mock.restore();
        }
      },
    );

    await t.test(
      "fragment hydration is bounded, ordered, and integrity checked",
      async () => {
        const spanId = "a".repeat(16);
        const bodies = Array.from({ length: 12 }, (_, i) => `fragment-${i};`);
        const parts: { id: string }[] = [];
        for (const [i, body] of bodies.entries()) {
          parts.push(
            await store.insert("evidence", {
              runId: run.id,
              phase: "explore",
              kind: "trace",
              contextId: run.id,
              action: { action: "Fragment" },
              observation: { body },
              trace: {
                source: `fragment-${i}`,
                traceId: run.id.replaceAll("-", ""),
                spanId: i.toString(16).padStart(16, "0"),
                type: "evidence",
                name: "Fragment",
                status: "completed",
                timing: "observed",
                fragmentOf: spanId,
              },
            }),
          );
        }
        const body = "start;" + bodies.join("");
        const parent = await store.insert("evidence", {
          runId: run.id,
          phase: "explore",
          kind: "trace",
          contextId: run.id,
          action: { action: "Trace" },
          observation: { body: "start;" },
          trace: {
            source: "parent",
            traceId: run.id.replaceAll("-", ""),
            spanId,
            type: "evidence",
            name: "Parent",
            status: "completed",
            timing: "observed",
            parts: parts.map((part) => part.id),
            payloadHash: createHash("sha256").update(body).digest("hex"),
          },
        });
        peak = 0;
        delay = true;
        try {
          assert.equal(
            (await store.get("evidence", parent.id)).observation.body,
            body,
          );
          assert(
            peak > 1 && peak <= 8,
            `Expected 2–8 concurrent downloads, got ${peak}`,
          );
          receipt.fragmentPeakDownloads = peak;
          // A full run contains both the parts and their parent.
          downloads.length = 0;
          await store.forRun("evidence", run.id);
          const partDownloads = downloads.filter((file) =>
            parts.some((part) => file === `${part.id}.json`),
          ).length;
          // Simulate a previously saved manifest without using today's writer.
          const legacy = {
            ...parent,
            id: randomUUID(),
            trace: {
              ...parent.trace!,
              parts: [parts[0]!.id, parts[0]!.id],
              payloadHash: createHash("sha256")
                .update("start;" + bodies[0]!.repeat(2))
                .digest("hex"),
            },
          };
          const blob = await putEvidence(owner, legacy);
          downloads.length = 0;
          const result = await Promise.allSettled([
            store.hydrate({ ...legacy, blob }),
          ]);
          const repeatDownloads = downloads.filter(
            (file) => file === `${parts[0]!.id}.json`,
          ).length;
          t.diagnostic(
            JSON.stringify({
              partDownloads,
              repeatDownloads,
              legacy: result[0].status,
            }),
          );
          assert.equal(result[0].status, "rejected");
          assert.match(
            String(result[0].reason),
            /Invalid trace content reference/,
          );
          assert.equal(repeatDownloads, 0);
          assert.equal(downloads.length, 0);
          // The last reference is a parent. None of the earlier valid
          // fragments should be downloaded before that is discovered.
          const nested = {
            ...parent,
            id: randomUUID(),
            trace: {
              ...parent.trace!,
              parts: [...parent.trace!.parts!, parent.id],
            },
          };
          const nestedBlob = await putEvidence(owner, nested);
          await assert.rejects(
            store.hydrate({ ...nested, blob: nestedBlob }),
            /Invalid trace content reference/,
          );
          assert.deepEqual(downloads, [`${nested.id}.json`]);
          assert.equal(partDownloads, parts.length);
          // The first parent fits in the first export chunk. The next one
          // needs parts from both sides of the 20-record boundary.
          const wide = await saveTrace(
            store,
            run,
            traceStep(run, "wide", {
              type: "message",
              name: "Wide",
              timing: "observed",
              status: "completed",
            }),
            "x".repeat(21 * 30000),
          );
          const ids = [...parent.trace!.parts!, ...wide.trace!.parts!];
          const get = store.get.bind(store);
          const held: (number | undefined)[] = [];
          store.get = (kind, id, fragments) => {
            if (kind === "evidence") held.push(fragments?.size);
            return get(kind, id, fragments);
          };
          try {
            downloads.length = 0;
            const records = (await (await api(`/runs/${run.id}/export`)).json())
              .evidence;
            assert.equal(
              records.find((e: { id: string }) => e.id === parent.id)
                .observation.body,
              body,
            );
            const firstChunk = records
              .slice(0, 20)
              .filter((e: { id: string }) => wide.trace!.parts!.includes(e.id));
            assert(firstChunk.length > 0);
            const heldAfterChunk = held[20];
            for (const id of ids)
              assert.equal(
                downloads.filter((file) => file === `${id}.json`).length,
                1,
              );

            held.length = 0;
            downloads.length = 0;
            const trace = await (await api(`/runs/${run.id}/trace`)).json();
            assert(JSON.stringify(trace).includes(body));
            for (const id of ids)
              assert.equal(
                downloads.filter((file) => file === `${id}.json`).length,
                1,
              );
            t.diagnostic(
              JSON.stringify({
                heldAfterChunk,
                pending: firstChunk.length,
                traceCaches: held.filter((size) => size !== undefined).length,
              }),
            );
            assert.equal(heldAfterChunk, firstChunk.length);
            assert(
              held.length >= 2 && held.every((size) => size === undefined),
            );
          } finally {
            store.get = get;
          }
          const path = [...blobs.keys()].find((key) =>
            key.endsWith(`/${parts[0]!.id}.json`),
          )!;
          blobs.set(path, Buffer.from("tampered"));
          await assert.rejects(store.get("evidence", parent.id), /integrity/i);
        } finally {
          delay = false;
        }
      },
    );
    // Failures: a repeat view downloads the whole evidence object again; a
    // cached copy skips the owner or expiry check; a PNG is labelled as JPEG;
    // a changed or unknown validator returns 304 with nothing to show.
    await t.test(
      "repeat screenshot views revalidate without storage reads",
      async () => {
        const image = Buffer.concat([
          Buffer.from("89504e470d0a1a0a0000000d", "hex"),
          randomBytes(2048),
        ]);
        const shot = await store.insert("evidence", {
          runId: run.id,
          phase: "explore",
          kind: "browser",
          contextId: run.id,
          action: { action: "screenshot" },
          observation: {
            url: "https://example.test/checkout",
            screenshot: {
              mediaType: "image/png",
              data: image.toString("base64"),
            },
          },
        });
        const path = `/evidence/${shot.id}/screenshot`;
        downloads.length = 0;
        const first = await api(path);
        assert.equal(first.status, 200);
        assert.equal(first.headers.get("content-type"), "image/png");
        const cacheControl = first.headers.get("cache-control") || "";
        assert.match(cacheControl, /^private, max-age=\d+$/);
        const etag = first.headers.get("etag") || "";
        assert.match(etag, /^"[^"]+"$/);
        assert.deepEqual(Buffer.from(await first.arrayBuffer()), image);
        assert.deepEqual(downloads, [`${shot.id}.json`]);

        downloads.length = 0;
        for (let view = 0; view < 4; view++) {
          const repeat = await api(path, { "if-none-match": etag });
          assert.equal(repeat.status, 304);
          assert.equal(await repeat.text(), "");
          assert.equal(repeat.headers.get("etag"), etag);
          assert.equal(repeat.headers.get("cache-control"), cacheControl);
        }
        assert.equal(downloads.length, 0);

        const changed = await api(path, { "if-none-match": '"other"' });
        assert.equal(changed.status, 200);
        assert.deepEqual(Buffer.from(await changed.arrayBuffer()), image);
        assert.equal(downloads.length, 1);

        await assert.rejects(
          hostedAPI(
            new Request(`https://lux.test/api/v1${path}`, {
              headers: { "if-none-match": etag },
            }),
            "clerk:outsider",
          ),
          /not found/i,
        );
        const runData = await store.get("run", run.id);
        await store.query(
          "UPDATE lux_records SET data=$3 WHERE owner=$1 AND kind='run' AND id=$2",
          [
            owner,
            run.id,
            JSON.stringify({ ...runData, completedAt: "2000-01-01T00:00:00Z" }),
          ],
        );
        try {
          await assert.rejects(
            api(path, { "if-none-match": etag }),
            /expired/i,
          );
        } finally {
          await store.query(
            "UPDATE lux_records SET data=$3 WHERE owner=$1 AND kind='run' AND id=$2",
            [owner, run.id, JSON.stringify(runData)],
          );
        }
        receipt.screenshot = {
          firstViewDownloads: 1,
          repeatViewStatus: 304,
          repeatViewDownloads: 0,
          cacheControl,
        };
      },
    );
    await t.test(
      "the inbox finds related findings through indexes in a large workspace",
      async () => {
        // Unrelated duplicates the inbox page skips; enough rows that a full
        // scan of the workspace is the planner's alternative to the indexes.
        // Small batches keep each statement inside the database's time limit.
        for (let batch = 0; batch < 20; batch++)
          await pool.query(
            `INSERT INTO lux_records(owner,kind,id,data)
             SELECT $1,'finding',gen_random_uuid(),jsonb_build_object('projectId',$2::text,'runId',$3::text,
               'title','Seeded '||g,'status','duplicate','duplicateOf',gen_random_uuid()::text)
             FROM generate_series(1,1000) g`,
            [owner, project.id, run.id],
          );
        await pool.query("ANALYZE lux_records");
        const original = store.query.bind(store);
        const related: [string, unknown[]][] = [];
        const mock = t.mock.method(
          store,
          "query",
          (sql: string, values: unknown[] = []) => {
            if (/kind='finding'[\s\S]*data->>'duplicateOf'=ANY/.test(sql))
              related.push([sql, values]);
            return original(sql, values);
          },
        );
        let queue;
        try {
          queue = await listFindingQueue(store);
        } finally {
          mock.mock.restore();
        }
        assert.equal(
          queue.items.find((item) => item.id === finding.id)?.observationCount,
          2,
        );
        assert.equal(related.length, 1);
        const [sql, values] = related[0]!;
        const plan = (
          await pool.query(`EXPLAIN (ANALYZE, COSTS OFF) ${sql}`, values)
        ).rows
          .map((row) => row["QUERY PLAN"])
          .join("\n");
        receipt.relatedFindingsPlan = plan;
        assert.doesNotMatch(plan, /Seq Scan/, plan);
        assert.match(plan, /lux_records_pkey/, plan);
        assert.match(plan, /lux_findings_original/, plan);
      },
    );
    await mkdir("test-results/efficient-reads", { recursive: true });
    await writeFile(
      "test-results/efficient-reads/receipt.json",
      JSON.stringify(receipt, null, 2) + "\n",
    );
  },
);
