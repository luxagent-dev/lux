// Failures: deleting a project keeps its findings, but opening a kept
// finding's queue view fails with "project not found" instead of showing it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { csrf, hostedAPI } from "../src/hosted-api.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

test(
  "a finding stays viewable after its project is deleted",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `deleted_project_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      APP_ORIGIN: "https://lux.test",
      LUX_CSRF_SECRET: randomBytes(32).toString("base64"),
    });
    const pool = database();
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    await migrate(pool);

    const owner = `clerk:${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    const project = await store.insert(
      "project",
      projectSchema.parse({
        name: "Shop",
        origin: "https://shop.example.test",
      }),
    );
    const agent = await store.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        projectId: project.id,
        name: "Checkout check",
        task: "Check the checkout page",
      }),
    );
    // A finished hosted run, so deletion finds nothing left to clean up.
    const run = await store.insert("run", {
      agentId: agent.id,
      snapshot: { project, agent },
      execution: "openai_hosted",
      state: "completed",
      completedAt: new Date().toISOString(),
      phase: "explore",
      verifierSessionIds: [],
      actions: 0,
      deadline: Date.now() + 60_000,
      cleanPasses: 0,
      discoveryVersion: 1,
    });
    const finding = await store.insert("finding", {
      runId: run.id,
      projectId: project.id,
      title: "The checkout page fails",
      severity: "medium",
      surface: "/checkout",
      expected: "The page loads",
      basis: "The route is public",
      actual: "The page returns an error",
      steps: "Open checkout",
      evidenceIds: [],
      assertion: { field: "status", operator: "equals", value: 200 },
      status: "confirmed",
      fingerprint: randomUUID(),
    });

    // The signed-in dashboard user, as the web app calls these routes.
    const api = (path: string, method = "GET", body?: string) =>
      hostedAPI(
        new Request(`https://lux.test/api${path}`, {
          method,
          ...(body === undefined ? {} : { body }),
          headers: {
            origin: "https://lux.test",
            "content-type": "application/json",
            "x-lux-csrf": csrf(owner),
          },
        }),
        owner,
        undefined,
        store,
      );
    const remove = async (path: string) => {
      const response = await api(path, "DELETE");
      assert.equal(response.status, 200, await response.text());
    };
    await remove(`/agents/${agent.id}`);
    await remove(`/projects/${project.id}`);

    const search = await (await api("/findings/search", "POST", "{}")).json();
    assert.equal(search.items[0]?.id, finding.id);
    const removedName = search.items[0]?.projectName;

    const response = await api(`/findings/${finding.id}/queue`);
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    assert.equal(body.finding.id, finding.id);
    assert.equal(body.finding.title, "The checkout page fails");
    assert.equal(body.finding.projectName, removedName);
    assert.deepEqual(
      body.groupingFindings.map((item: { id: string }) => item.id),
      [finding.id],
    );
  },
);
