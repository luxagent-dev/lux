// Failures: a live run page downloads every saved record again on each poll,
// so the download grows with the run; an update misses new activity, evidence
// or findings; a record saved out of order, an observation later replaced by
// its activity entry, or expired evidence leaves the page with a stale copy
// that it never reads again; agents cannot ask for updates.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { mergeRunDetail, newestRunRecord } from "../src/run-detail-updates.ts";
import type { Detail } from "../web/model.ts";

test(
  "live run updates send only new records and converge with a full read",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `run_updates_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const blobs = new Map<string, Buffer>();
    const server = createServer(async (request, response) => {
      const path = new URL(request.url!, "http://localhost").pathname;
      if (request.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        blobs.set(path, Buffer.concat(chunks));
        return response.writeHead(200).end();
      }
      const body = blobs.get(path);
      if (!body) return response.writeHead(404).end();
      response.writeHead(200, { "Content-Length": body.length }).end(body);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    assert(address && typeof address !== "string");
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "local-test",
      AWS_SECRET_ACCESS_KEY: "local-test",
      S3_BUCKET: "lux-test",
      AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${address.port}`,
      APP_ORIGIN: "https://lux.test",
    });
    const pool = database();
    t.after(async () => {
      await pool.end();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    await migrate(pool);
    const owner = `clerk:user_${randomUUID().replaceAll("-", "")}`;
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
      execution: "openai_hosted",
      state: "running",
      phase: "explore",
      actions: 0,
      verifierSessionIds: [],
      deadline: Date.now() + 3600000,
      cleanPasses: 0,
      discoveryVersion: 1,
    });
    const read = async (after?: string) => {
      const response = await hostedAPI(
        new Request(
          `https://lux.test/api/runs/${run.id}${after ? `?after=${encodeURIComponent(after)}` : ""}`,
        ),
        owner,
        undefined,
        store,
      );
      assert.equal(response.status, 200);
      const text = await response.text();
      return { bytes: text.length, detail: JSON.parse(text) as Detail };
    };
    let step = 0;
    const evidence = (kind = "browser") =>
      store.insert("evidence", {
        runId: run.id,
        phase: "explore",
        kind,
        contextId: run.id,
        action: { action: "click", selector: `#button-${step}` },
        observation: {
          url: `https://example.test/page/${step++}`,
          body: "x".repeat(400),
        },
      });
    const event = (message: string, evidenceIds: string[] = []) =>
      store.insert("event", {
        runId: run.id,
        message,
        details: {
          tool: "browser",
          phase: "explore",
          outcome: "recorded",
          evidenceIds,
        },
      });
    const grow = async (count: number) => {
      for (let i = 0; i < count; i++) {
        const saved = await evidence();
        await event(`Clicked button ${step}`, [saved.id]);
      }
    };
    const ids = (records: { id: string }[]) =>
      records.map((record) => record.id).sort();
    const same = (merged: Detail, full: Detail) => {
      assert.deepEqual(ids(merged.events), ids(full.events));
      assert.deepEqual(ids(merged.evidence), ids(full.evidence));
      assert.deepEqual(ids(merged.findings), ids(full.findings));
      assert.equal(merged.revision, full.revision);
    };
    // One poll: the page holds `held`, the run gains one action and finding.
    const poll = async (held: Detail) => {
      const saved = await evidence();
      await event("Opened checkout", [saved.id]);
      await store.insert("finding", {
        projectId: project.id,
        runId: run.id,
        title: `Checkout fails ${step}`,
        severity: "high",
        status: "confirmed",
        surface: "https://example.test/checkout",
        expected: "Loads",
        actual: "Error",
        steps: "Open checkout",
        basis: "Public checkout",
        evidenceIds: [saved.id],
        fingerprint: randomUUID(),
      });
      const update = await read(newestRunRecord(held));
      const merged = await mergeRunDetail(held, update.detail);
      assert(merged, "A clean update must merge");
      const full = await read();
      same(merged, full.detail);
      assert(merged.events.some((item) => item.message === "Opened checkout"));
      assert(merged.evidence.some((item) => item.id === saved.id));
      return { updateBytes: update.bytes, fullBytes: full.bytes, full };
    };

    await grow(20);
    const small = await poll((await read()).detail);
    await grow(280);
    const large = await poll((await read()).detail);
    assert(
      large.updateBytes - small.updateBytes < 2_000,
      `Update grew from ${small.updateBytes} to ${large.updateBytes} bytes`,
    );
    assert(large.updateBytes * 5 < large.fullBytes);

    // A record saved before the page's newest one is missed by the update,
    // and the digest sends the page back for a full read.
    const held = large.full.detail;
    const late = randomUUID();
    await store.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'event',$2,$3)",
      [
        owner,
        late,
        JSON.stringify({
          id: late,
          runId: run.id,
          createdAt: "2000-01-01T00:00:00.000Z",
          message: "Saved late",
        }),
      ],
    );
    await evidence();
    assert.equal(
      await mergeRunDetail(held, (await read(newestRunRecord(held))).detail),
      undefined,
    );

    // An observation shown on its own until its activity entry arrives.
    const current = (await read()).detail;
    const observed = await evidence();
    const withObservation = await mergeRunDetail(
      current,
      (await read(newestRunRecord(current))).detail,
    );
    assert(withObservation);
    assert(withObservation.events.some((item) => item.id === observed.id));
    await event("Clicked after the observation", [observed.id]);
    assert.equal(
      await mergeRunDetail(
        withObservation,
        (await read(newestRunRecord(withObservation))).detail,
      ),
      undefined,
    );

    await assert.rejects(read("yesterday"), /after|datetime|invalid/i);

    const tool = await callCustomerTool(
      "lux_get_runs_by_id",
      { id: run.id, query: { after: newestRunRecord(current) } },
      { id: "test", owner, scopes: ["read"] },
    );
    assert.equal(tool.isError, false, JSON.stringify(tool.content));
    const toolResult = JSON.parse(
      (tool.content[0] as { text: string }).text,
    ).result;
    assert(toolResult.recordsDigest);
    assert(toolResult.evidence.length < current.evidence.length);

    await mkdir("test-results/run-detail-updates", { recursive: true });
    await writeFile(
      "test-results/run-detail-updates/receipt.json",
      JSON.stringify(
        {
          command:
            "LUX_TEST_DATABASE_URL=<disposable database> node --test test/run-detail-updates.test.ts",
          pollAfterOneActionAndFinding: [
            {
              evidenceRecords: small.full.detail.evidence.length,
              fullReadBytes: small.fullBytes,
              updateBytes: small.updateBytes,
            },
            {
              evidenceRecords: large.full.detail.evidence.length,
              fullReadBytes: large.fullBytes,
              updateBytes: large.updateBytes,
            },
          ],
          mergedMatchesFullRead: true,
          outOfOrderRecordForcesFullRead: true,
          replacedObservationForcesFullRead: true,
        },
        null,
        2,
      ) + "\n",
    );
  },
);
