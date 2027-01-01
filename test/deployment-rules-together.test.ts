// Failures: a deployment starts one customer's agent after another's, so the
// last waits for every GitHub answer before it and the webhook runs out of time;
// one customer without access stops the others; the starts use every database
// connection; the same delivery starts an agent twice; a rule that is off runs.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { receiveGithubWebhook } from "../src/github-deployments.ts";
import { missingServices } from "../src/hosted-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";
import { workTogether } from "./work-together.ts";

test("a deployment starts the agents of several customers together", async (t) => {
  const f = await pageFixture();
  for (const name of missingServices()) process.env[name] = "local-test";
  for (const method of ["warn", "error"] as const)
    t.mock.method(console, method, () => {});
  const environment = "production";
  const answers = workTogether();
  const asked: string[] = [];
  let refused = "";
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.hostname === "api.openai.com")
        return Response.json({
          id: url.pathname.split("/").at(-1),
          object: "model",
        });
      assert.equal(url.href, "https://api.github.com/repos/acme/shop");
      const token = request.headers.get("authorization")!.slice(7);
      asked.push(token);
      await answers.work();
      return token === refused
        ? new Response("{}", { status: 404 })
        : Response.json({ id: 34, full_name: "acme/shop" });
    },
  );

  const customer = async (
    index: number,
    installation: number,
    projects = 1,
  ) => {
    const owner = person();
    const store = new PostgresStore(owner, f.pool);
    const token = `customer-${index}`;
    await f.pool.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [owner, seal("sk-test-key", `${owner}:openai`)],
    );
    await f.pool.query(
      `INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box)
       VALUES($1,$2,'acme',99,$3)`,
      [
        owner,
        installation,
        seal(token, `${owner}:${installation}:github:access`),
      ],
    );
    const rules = [];
    for (let at = 0; at < projects; at++) {
      const project = await store.insert(
        "project",
        projectSchema.parse({
          origin: `https://shop${index}-${at}.example.com`,
        }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          mode: "vanilla",
          execution: "openai_hosted",
          task: "Check the shop.",
          maxCostCents: 100,
        }),
      );
      const rule = randomUUID();
      await f.pool.query(
        `INSERT INTO lux_deployment_rules(id,owner,installation_id,repository_id,repository_name,agent_id,environment,enabled,max_runs_per_day)
         VALUES($1,$2,$3,34,'acme/shop',$4,$5,true,20)`,
        [rule, owner, installation, agent.id, environment],
      );
      rules.push({ rule, project, agent });
    }
    return { owner, store, token, rules, installation };
  };

  const deploy = (id: number) => {
    const created_at = new Date().toISOString();
    return receiveGithubWebhook(
      new PostgresStore("__github__", f.pool),
      "deployment_status",
      {
        installation: { id: 12 },
        repository: { id: 34, full_name: "acme/shop" },
        deployment: {
          id,
          environment: "Production",
          sha: "a".repeat(40),
          created_at,
        },
        deployment_status: { id, state: "success", created_at },
      },
    );
  };
  try {
    await f.pool.query(
      "INSERT INTO lux_platform_limits(owner,concurrent_runs) VALUES('__platform__',50) ON CONFLICT(owner) DO UPDATE SET concurrent_runs=50",
    );

    const all: Awaited<ReturnType<typeof customer>>[] = [];
    for (let index = 0; index < 5; index++) all.push(await customer(index, 12));
    const off = await customer(5, 12);
    await f.pool.query(
      "UPDATE lux_deployment_rules SET enabled=false WHERE owner=$1",
      [off.owner],
    );
    const elsewhere = await customer(6, 13);
    const runs = async (one: (typeof all)[number]) =>
      (await one.store.list("run")).map((run) => run.deployment?.deploymentId);
    refused = all[1]!.token;
    answers.expect(3);
    await deploy(1);
    assert.equal(answers.most, 3);
    assert.equal(asked.length, 5);
    for (const one of all)
      assert.deepEqual(await runs(one), one.token === refused ? [] : [1]);
    for (const one of [off, elsewhere]) assert.deepEqual(await runs(one), []);

    // GitHub sends the same delivery again.
    await deploy(1);
    for (const one of all)
      assert.equal((await runs(one)).length, one.token === refused ? 0 : 1);
  } finally {
    await f.close();
  }
});
