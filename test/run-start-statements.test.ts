// Failures: starting a run saves the whole run again for each group of facts,
// and reads the same limits and the same run several times, while every other
// start waits; the saved run loses a fact; a start or a continuation passes the
// account's run limit; the reservation has the wrong price.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { seal } from "../src/secrets.ts";
import { PostgresStore } from "../src/postgres.ts";

test(
  "starting a run saves it once and reads each limit once",
  { skip: !process.env.LUX_TEST_DATABASE_URL, timeout: 60000 },
  async (t) => {
    const app = await enterpriseFixture("run_start");
    Object.assign(process.env, {
      CLERK_SECRET_KEY: "synthetic",
      CLERK_WEBHOOK_SIGNING_SECRET: "synthetic",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "synthetic",
    });
    t.mock.method(globalThis, "fetch", async () => Response.json({ id: "m" }));
    const actor = `user_${randomUUID().replaceAll("-", "")}`;
    let statements: { sql: string; values: unknown[] }[] = [];
    const query = PostgresStore.prototype.query;
    t.mock.method(
      PostgresStore.prototype,
      "query",
      function (this: PostgresStore, ...args: Parameters<typeof query>) {
        statements.push({ sql: args[0], values: args[1] ?? [] });
        return query.apply(this, args);
      },
    );
    const count = (pattern: RegExp, value?: string) =>
      statements.filter(
        ({ sql, values }) =>
          pattern.test(sql) && (!value || values.includes(value)),
      ).length;
    try {
      const { owner } = (
        await app.call(actor, "/workspaces", "POST", { name: "Acme" })
      ).data;
      await app.pool.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [owner, seal("sk-synthetic-key", `${owner}:openai`)],
      );
      const agent = async (name: string) => {
        const project = await app.call(
          actor,
          "/projects",
          "POST",
          { name, origin: `https://${name}.example.test` },
          owner,
        );
        const saved = await app.call(
          actor,
          "/agents",
          "POST",
          {
            projectId: project.data.id,
            name,
            task: "Test the shop",
            model: "gpt-6-luna",
            maxFindings: 3,
          },
          owner,
        );
        assert.equal(saved.status, 201, JSON.stringify(saved.data));
        return saved.data.id as string;
      };
      const start = (id: string) =>
        app.call(actor, `/agents/${id}/runs`, "POST", {}, owner);
      const first = await agent("first"),
        second = await agent("second"),
        third = await agent("third");

      statements = [];
      const started = await start(first);
      assert.equal(started.status, 201, JSON.stringify(started.data));
      const id = started.data.id as string;
      assert.equal(count(/^UPDATE lux_records/, id), 1, "run saved again");
      assert.equal(count(/^SELECT data FROM lux_records/, id), 1, "run reads");
      assert.equal(count(/allowed_monthly_cents/), 1, "limit reads");
      assert.equal(count(/FROM lux_jobs WHERE owner/), 1, "run counts");

      const run = await new PostgresStore(owner, app.pool).get("run", id);
      assert.equal(run.startedBy, `clerk:${actor}`);
      assert.equal(run.providerKeyId, "default");
      assert.equal(run.providerKeyRevision, 1);
      assert.equal(run.providerKeyName, "Default");
      assert.equal(run.execution, "openai_hosted");
      assert.equal(run.model, "gpt-6-luna");
      assert.equal(run.snapshot.agent.mode, "vanilla");
      assert.equal(run.snapshot.agent.maxFindings, 3);
      const reservation = (
        await app.pool.query("SELECT * FROM lux_reservations WHERE run_id=$1", [
          id,
        ])
      ).rows;
      assert.equal(reservation.length, 1);
      assert.equal(reservation[0].attempt_id, run.sessionAttempt);
      assert.equal(reservation[0].worker_region, "openai");
      const facts = (
        await app.pool.query(
          "SELECT facts FROM lux_run_attribution WHERE run_id=$1",
          [id],
        )
      ).rows[0].facts;
      assert.equal(facts.execution, "openai_hosted");
      assert.equal(facts.snapshot.agent.mode, "vanilla");
      const audit = await app.pool.query(
        "SELECT 1 FROM lux_workspace_audit WHERE owner=$1 AND outcome='succeeded' AND resources::text LIKE '%'||$2||'%'",
        [owner, id],
      );
      assert(audit.rowCount, "the start is in the audit log");

      // The account allows two runs at once.
      assert.equal((await start(second)).status, 201);
      await start(third);
      const running = await app.pool.query(
        "SELECT 1 FROM lux_records WHERE owner=$1 AND kind='run'",
        [owner],
      );
      assert.equal(running.rowCount, 2);
    } finally {
      await app.close();
    }
  },
);
