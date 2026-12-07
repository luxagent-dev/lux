// Failures: a run reader misses a new event or evidence item, misses an edit
// to a finding, coverage item or resource, or sees the revision change when
// nothing about the run changed.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

test(
  "run revisions change for new run records and edited run content",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const schema = "run_revision_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: url.href });
    await admin.query("CREATE SCHEMA " + schema);
    url.searchParams.set("options", "-c search_path=" + schema);
    const pool = new Pool({ connectionString: url.href });
    process.env.LUX_CSRF_SECRET = "synthetic-run-revision-secret";
    const store = new PostgresStore("run-revision:test", pool);
    try {
      await migrate(pool);
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({ projectId: project.id }),
      );
      const run = await store.insert("run", {
        agentId: agent.id,
        snapshot: { project, agent },
        execution: "openai_hosted",
        state: "running",
        phase: "explore",
        actions: 0,
        verifierSessionIds: [],
        deadline: Date.now() + 600000,
        cleanPasses: 0,
        discoveryVersion: 1,
      });
      const revision = async () => {
        const response = await hostedAPI(
          new Request(`https://lux.test/api/runs/${run.id}/revision`),
          store.owner,
          undefined,
          store,
        );
        assert.equal(response.status, 200);
        return ((await response.json()) as { revision: string }).revision;
      };
      const save = (kind: string, data: Record<string, unknown>) => {
        const id = randomUUID();
        return store
          .query(
            "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
            [
              store.owner,
              kind,
              id,
              {
                ...data,
                id,
                runId: run.id,
                createdAt: new Date().toISOString(),
              },
            ],
          )
          .then(() => id);
      };
      const edit = (id: string, updatedAt: string) =>
        store.query(
          "UPDATE lux_records SET data=data || $3::jsonb WHERE owner=$1 AND id=$2",
          [store.owner, id, { updatedAt }],
        );

      const seen: Record<string, boolean> = {};
      let current = await revision();
      assert.equal(
        await revision(),
        current,
        "Unchanged runs keep their revision",
      );
      const expectChange = async (
        name: string,
        change: () => Promise<unknown>,
      ) => {
        await change();
        const next = await revision();
        assert.notEqual(next, current, `${name} must change the run revision`);
        seen[name] = true;
        current = next;
      };
      await expectChange("new event", () =>
        save("event", { message: "Opened the sign-in page." }),
      );
      await expectChange("new evidence", () =>
        save("evidence", { phase: "explore", kind: "http" }),
      );
      const finding = await save("finding", { title: "Login fails" });
      const coverage = await save("coverage", {
        key: "login",
        status: "planned",
      });
      const resource = await save("resource", { label: "Test user" });
      current = await revision();
      await expectChange("edited finding", () =>
        edit(finding, "2030-01-01T00:00:00.000Z"),
      );
      await expectChange("edited coverage", () =>
        edit(coverage, "2030-01-02T00:00:00.000Z"),
      );
      await expectChange("edited resource", () =>
        edit(resource, "2030-01-03T00:00:00.000Z"),
      );
      assert.equal(
        await revision(),
        current,
        "Unchanged runs keep their revision",
      );

      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/run-revision.json",
        JSON.stringify(
          {
            command:
              "LUX_TEST_DATABASE_URL=<disposable database> node --test test/run-revision.test.ts",
            unchangedRunKeepsRevision: true,
            changes: seen,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
      await admin.end();
    }
  },
);
