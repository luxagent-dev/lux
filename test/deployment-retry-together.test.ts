// Failures: a slow answer from GitHub for one customer holds up every other
// customer's waiting deployment; one customer's deployments start together or
// out of order; the starts use every database connection and wait for each
// other; a failure or a refusal stops the others; a start begins after the
// deadline; a deployment starts two runs.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { agentSchema, projectSchema, type Agent } from "../src/domain.ts";
import { retryDeployments } from "../src/github-deployments.ts";
import { missingServices } from "../src/hosted-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";

test(
  "waiting deployments of several customers start together",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    for (const name of missingServices()) process.env[name] = "local-test";
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "error", () => {});
    const working = new Map<string, number>();
    let most = 0,
      mostEach = 0,
      refused = "";
    const order: string[] = [];
    const repositories = ["acme/shop", "acme/tools"];
    t.mock.method(
      globalThis,
      "fetch",
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.hostname === "api.openai.com") {
          await new Promise((done) => setTimeout(done, 40));
          return Response.json({
            id: url.pathname.split("/").at(-1),
            object: "model",
          });
        }
        assert.equal(url.hostname, "api.github.com");
        const customer = request.headers
          .get("authorization")!
          .replace("Bearer ", "");
        order.push(customer);
        working.set(customer, (working.get(customer) ?? 0) + 1);
        most = Math.max(
          most,
          [...working.values()].reduce((a, b) => a + b, 0),
        );
        mostEach = Math.max(mostEach, working.get(customer)!);
        await new Promise((done) => setTimeout(done, 60));
        working.set(customer, working.get(customer)! - 1);
        return customer === refused
          ? new Response("{}", { status: 404 })
          : Response.json({
              id: url.pathname.endsWith("shop") ? 34 : 35,
              full_name: url.pathname.replace("/repos/", ""),
            });
      },
    );
    const customer = async (index: number) => {
      const owner = person();
      const store = new PostgresStore(owner, f.pool);
      const agents: Agent[] = [];
      for (const name of ["one", "two"]) {
        const project = await store.insert(
          "project",
          projectSchema.parse({
            origin: `https://${name}${index}.example.com`,
          }),
        );
        agents.push(
          await store.insert(
            "agent",
            agentSchema.parse({
              projectId: project.id,
              name,
              mode: "vanilla",
              execution: "openai_hosted",
              task: `Check ${name}.`,
              maxCostCents: 100,
            }),
          ),
        );
      }
      await f.pool.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [owner, seal("sk-test-key", `${owner}:openai`)],
      );
      const token = `customer-${index}`;
      await f.pool.query(
        `INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box)
         VALUES($1,$2,'acme',99,$3)`,
        [
          owner,
          100 + index,
          seal(token, `${owner}:${100 + index}:github:access`),
        ],
      );
      const rules: string[] = [];
      for (const agent of agents) {
        const rule = randomUUID();
        await f.pool.query(
          `INSERT INTO lux_deployment_rules(id,owner,installation_id,repository_id,repository_name,agent_id,enabled,max_runs_per_day)
           VALUES($1,$2,$3,$5,$6,$4,true,20)`,
          [
            rule,
            owner,
            100 + index,
            agent.id,
            34 + rules.length,
            repositories[rules.length],
          ],
        );
        rules.push(rule);
      }
      return {
        token,
        runs: async () => (await store.list("run")).length,
        end: async () => {
          for (const run of await store.active())
            await store.update("run", run.id, { state: "completed" });
        },
        wait: (rule: number, deployment: number, minutesAgo = 1) =>
          f.pool.query(
            `INSERT INTO lux_deployment_events(rule_id,deployment_id,status_id,result,next_attempt_at,retry_agent_id,retry_installation_id,retry_repository)
             VALUES($1,$2,$2,'pending',now()-$3*interval '1 minute',$4,$5,$6)`,
            [
              rules[rule],
              deployment,
              minutesAgo,
              agents[rule]!.id,
              100 + index,
              repositories[rule],
            ],
          ),
      };
    };
    const results = async () =>
      (
        await f.pool.query(
          "SELECT deployment_id::int AS id,result,reason FROM lux_deployment_events ORDER BY deployment_id",
        )
      ).rows;
    // The dispatcher holds one connection while it works.
    const held = await f.pool.connect();
    try {
      await f.pool.query(
        "INSERT INTO lux_platform_limits(owner,concurrent_runs) VALUES('__platform__',50) ON CONFLICT(owner) DO UPDATE SET concurrent_runs=50",
      );
      const all: Awaited<ReturnType<typeof customer>>[] = [];
      for (let index = 0; index < 7; index++) all.push(await customer(index));
      for (const [index, one] of all.entries()) await one.wait(0, 1 + index);
      await retryDeployments(Date.now() - 1);
      assert.equal(order.length, 0);
      refused = all[2]!.token;
      await retryDeployments(Date.now() + 30000);
      const first = await results();
      assert.deepEqual(
        first.map(({ result }) => result),
        all.map((_, index) => (index === 2 ? "skipped" : "queued")),
        first.map(({ reason }) => reason).join("|"),
      );
      assert(first[2].reason);
      assert.equal(most, 3);
      assert.equal(order.length, 7);
      assert.deepEqual(
        await Promise.all(all.map((one) => one.runs())),
        all.map((_, index) => (index === 2 ? 0 : 1)),
      );
      await retryDeployments(Date.now() + 30000);
      assert.equal(order.length, 7);

      // One customer's deployments start one at a time, the oldest first.
      for (const one of all) await one.end();
      refused = "";
      order.length = most = mostEach = 0;
      await f.pool.query("DELETE FROM lux_deployment_events");
      const failing = all[0]!;
      await failing.wait(0, 20, 9);
      await all[1]!.wait(0, 21, 8);
      await all[1]!.wait(1, 22, 7);
      await all[3]!.wait(0, 23, 6);
      // A start that fails without a saved reason stops no other start.
      await f.pool.query(
        `CREATE FUNCTION refuse_event() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN IF NEW.deployment_id=20 THEN RAISE EXCEPTION 'broken event'; END IF; RETURN NEW; END $$`,
      );
      await f.pool.query(
        "CREATE TRIGGER refuse_event BEFORE UPDATE ON lux_deployment_events FOR EACH ROW EXECUTE FUNCTION refuse_event()",
      );
      await assert.rejects(
        retryDeployments(Date.now() + 30000),
        /broken event/,
      );
      const second = await results();
      assert.deepEqual(
        second.map(({ result }) => result),
        ["pending", "queued", "queued", "queued"],
        JSON.stringify(second),
      );
      assert.equal(mostEach, 1);
      assert.equal(most, 3);
    } finally {
      held.release();
      await f.close();
    }
  },
);
