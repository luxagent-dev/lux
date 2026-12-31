// Failures: a page that shows a run's bugs and pictures downloads its activity,
// model steps and costs too; the smaller answer misses a bug, its fix state, a
// picture or a request that the full run has; storage locations reach the
// browser; expired evidence is shown; another workspace reads the run; agents
// cannot ask for it; the answer repeats the instructions Lux gives its agent.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import type { Detail } from "../web/model.ts";

test(
  "a run's results leave out its activity and model steps",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    process.env.APP_ORIGIN = "https://lux.test";
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    const owner = `clerk:user_${randomUUID()}`;
    const projectId = randomUUID();
    const at = (minute: number) =>
      new Date(Date.UTC(2026, 11, 1, 10, minute)).toISOString();
    const save = async (kind: string, data: Record<string, unknown>) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [owner, kind, id, { id, createdAt: at(0), ...data }],
      );
      return id;
    };
    const run = (data: Record<string, unknown> = {}) =>
      save("run", {
        agentId: randomUUID(),
        state: "completed",
        phase: "explore",
        prompts: { explore: "Find bugs.", verify: "Find bugs." },
        completedAt: new Date().toISOString(),
        snapshot: {
          project: { id: projectId, name: "Shop" },
          agent: { name: "Checkout", mode: "vanilla", model: "gpt-5" },
        },
        ...data,
      });
    const evidence = (
      runId: string,
      kind: string,
      observation: Record<string, unknown> = {},
      trace?: Record<string, unknown>,
    ) =>
      save("evidence", {
        runId,
        phase: "explore",
        kind,
        contextId: runId,
        action: { method: "GET", action: "click" },
        observation: { url: "https://shop.test/cart", ...observation },
        blob: { key: `evidence/private/${randomUUID()}`, hash: "0" },
        ...(trace ? { trace } : {}),
      });
    const read = async (path: string, as = owner) => {
      const response = await hostedAPI(
        new Request(`https://lux.test/api/runs/${path}`),
        as,
        undefined,
        new PostgresStore(as, pool),
      );
      assert.equal(response.status, 200);
      const text = await response.text();
      return { text, detail: JSON.parse(text) as Detail };
    };

    try {
      const id = await run();
      const picture = await evidence(id, "browser", { hasScreenshot: true });
      await evidence(id, "http", { status: 500 });
      await evidence(id, "browser_network", { status: 404 });
      for (let index = 0; index < 200; index++) {
        await evidence(
          id,
          "trace",
          {},
          { type: "message", name: "Step", preview: "x".repeat(200) },
        );
        await save("event", { runId: id, message: `Step ${index}` });
      }
      const bug = (data: Record<string, unknown> = {}) =>
        save("finding", {
          runId: id,
          projectId,
          title: "Cart total is wrong",
          status: "confirmed",
          severity: "high",
          evidenceIds: [picture],
          ...data,
        });
      const fixed = await bug();
      await bug({ status: "suspected" });
      await run({
        createdAt: at(5),
        fixCheck: { findingId: fixed },
        fixResult: { status: "fixed", observedAt: at(5) },
      });

      const full = await read(id);
      const statements: string[] = [];
      const query = pool.query.bind(pool);
      t.mock.method(pool, "query", (...args: Parameters<typeof query>) => {
        statements.push(String(args[0]));
        return query(...args);
      });
      const results = await read(`${id}?view=results`);
      t.mock.restoreAll();
      assert.ok(
        results.text.length < full.text.length / 20,
        `The full run is ${full.text.length} bytes; its results are ${results.text.length}`,
      );
      assert.ok(statements.length <= 10, statements.join("\n"));
      const { prompts, ...withoutPrompts } = full.detail.run;
      assert.equal(prompts?.explore, "Find bugs.");
      assert.deepEqual(results.detail, {
        run: withoutPrompts,
        evidenceExpired: false,
        evidence: full.detail.evidence.filter(({ kind }) => kind !== "trace"),
        findings: full.detail.findings,
      });
      assert.equal(results.detail.evidence.length, 3);
      assert.deepEqual(
        results.detail.findings.map(({ resolution }) => resolution).toSorted(),
        ["fixed", "open"],
      );
      for (const { text } of [full, results])
        assert.ok(!text.includes("evidence/private"));

      const tool = await callCustomerTool(
        "lux_get_runs_by_id",
        { id, query: { view: "results" } },
        { id: "test", owner, scopes: ["read"] },
      );
      assert.equal(tool.isError, false, JSON.stringify(tool.content));
      assert.deepEqual(
        JSON.parse((tool.content[0] as { text: string }).text).result,
        results.detail,
      );

      for (const query of ["view=other", `view=results&after=${at(0)}`])
        await assert.rejects(read(`${id}?${query}`));
      await assert.rejects(
        read(`${id}?view=results`, `clerk:user_${randomUUID()}`),
        { status: 404 },
      );

      await pool.query(
        "INSERT INTO lux_evidence_retention(owner,days) VALUES($1,1)",
        [owner],
      );
      const old = await run({ completedAt: "2026-01-01T00:00:00.000Z" });
      await evidence(old, "browser", { hasScreenshot: true });
      const expired = (await read(`${old}?view=results`)).detail;
      assert.equal(expired.evidenceExpired, true);
      assert.deepEqual(expired.evidence, []);
    } finally {
      t.mock.restoreAll();
      await pool.end();
      await db.close();
    }
  },
);
