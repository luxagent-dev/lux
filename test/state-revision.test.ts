import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { PostgresStore } from "../src/postgres.ts";

test(
  "account state skips unchanged reads and tracks every state input",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `state_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    const pool = new Pool({
      connectionString: url,
      options: `-c search_path=${schema}`,
    });
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      await migrate(pool);
      process.env.LUX_CSRF_SECRET = "state-revision-test";
      process.env.DATABASE_URL = url;
      const owner = `state:${randomUUID()}`;
      const store = new PostgresStore(owner, pool);
      const state = async (revision?: string) => {
        const path = revision
          ? `/api/state?revision=${encodeURIComponent(revision)}`
          : "/api/state";
        const response = await hostedAPI(
          new Request(`https://lux.test${path}`),
          owner,
          undefined,
          store,
        );
        assert.equal(response.status, 200);
        return response.json();
      };
      const first = await state();
      const queries: string[] = [];
      const query = store.query.bind(store);
      const spy = t.mock.method(
        store,
        "query",
        async (sql: string, values?: unknown[]) => {
          queries.push(sql);
          return query(sql, values);
        },
      );
      assert.deepEqual(await state(first.revision), {
        revision: first.revision,
        unchanged: true,
      });
      assert(!queries.some((sql) => sql.includes("FROM lux_records")));
      spy.mock.restore();

      const project = await store.insert(
        "project",
        projectSchema.parse({ name: "Target", origin: "https://target.test" }),
      );
      // State must preserve agent movement controls while avoiding related data
      // it removes from the response. History must keep its enriched contract.
      const agent = await store.insert(
        "agent",
        agentSchema.parse({ projectId: project.id }),
      );
      const stateQueries: string[] = [];
      const related = t.mock.method(
        store,
        "query",
        async (sql: string, values?: unknown[]) => {
          stateQueries.push(sql);
          return query(sql, values);
        },
      );
      const second = await state(first.revision);
      related.mock.restore();
      assert.equal(second.agents[0].canMoveUp, false);
      assert.equal(second.agents[0].canMoveDown, false);
      assert.equal(second.agents[0].id, agent.id);
      assert.equal(
        stateQueries.filter((sql) => sql.includes("CROSS JOIN LATERAL")).length,
        0,
      );
      assert.equal(
        stateQueries.filter((sql) =>
          sql.includes("data->>'name' name,data->>'origin' origin"),
        ).length,
        0,
      );
      assert.equal(
        stateQueries.filter((sql) =>
          sql.includes("SELECT project_id,name FROM lux_secrets"),
        ).length,
        1,
      );
      assert.equal(second.projects[0].id, project.id);
      assert.notEqual(second.revision, first.revision);
      const revision = async () =>
        (
          await store.query(
            "SELECT revision FROM lux_state_revisions WHERE owner=$1",
            [owner],
          )
        ).rows[0].revision as string;
      const changes = async (sql: string, values: unknown[]) => {
        const before = await revision();
        await store.query(sql, values);
        assert.notEqual(await revision(), before);
      };
      const beforeEvent = await revision();
      await store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'event',$2,'{}')",
        [owner, randomUUID()],
      );
      assert.equal(await revision(), beforeEvent);
      await store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,'{}')",
        [`other:${randomUUID()}`, randomUUID()],
      );
      assert.equal(await revision(), beforeEvent);
      await changes(
        "UPDATE lux_records SET data=data || '{\"name\":\"Updated\"}'::jsonb WHERE owner=$1 AND kind='project' AND id=$2",
        [owner, project.id],
      );
      await changes(
        "DELETE FROM lux_records WHERE owner=$1 AND kind='project' AND id=$2",
        [owner, project.id],
      );
      await changes(
        "INSERT INTO lux_secrets(owner,project_id,name,value) VALUES($1,$2,'test','value')",
        [owner, project.id],
      );
      await changes(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,'test',true)",
        [owner],
      );
      await changes(
        "INSERT INTO lux_usage(owner,month,minutes) VALUES($1,date_trunc('month',now())::date,1)",
        [owner],
      );
      await changes(
        "INSERT INTO lux_reservations(attempt_id,run_id,owner,month,reserved_minutes) VALUES($1,$2,$3,date_trunc('month',now())::date,1)",
        [randomUUID(), randomUUID(), owner],
      );
      const jobId = randomUUID();
      await changes(
        "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,expires_at,state) VALUES($1,$2,'','',$3,now() + interval '1 hour','active')",
        [jobId, owner, randomUUID()],
      );
      const beforeHeartbeat = await revision();
      await store.query(
        "UPDATE lux_jobs SET heartbeat_at=now() WHERE run_id=$1",
        [jobId],
      );
      assert.equal(await revision(), beforeHeartbeat);
      await changes("UPDATE lux_jobs SET state='retired' WHERE run_id=$1", [
        jobId,
      ]);
      await changes(
        "INSERT INTO lux_limits(owner,concurrent_runs,monthly_minutes) VALUES($1,2,300)",
        [owner],
      );
      await changes(
        "INSERT INTO lux_allowances(owner,concurrent_runs,monthly_minutes) VALUES($1,2,300)",
        [owner],
      );
      const beforeRepeat = await revision();
      await migrate(pool);
      assert.equal(await revision(), beforeRepeat);
      const latest = await state();
      assert.deepEqual(await state(latest.revision), {
        revision: latest.revision,
        unchanged: true,
      });
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  },
);
