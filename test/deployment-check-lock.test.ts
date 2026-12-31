// Failures: nothing else in the account can save while GitHub answers for a new
// deployment or a rule that is turned on; a delivery sent twice asks GitHub or
// starts a run twice; a rule turned off, or an agent that lost its cost limit,
// during the wait starts a run; a rule pointed at another repository during the
// wait is turned on; the reason for a refusal is lost; a retry stops working.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { publicGithub } from "./public-github.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import {
  receiveGithubWebhook,
  retryDeployments,
} from "../src/github-deployments.ts";
import { missingServices } from "../src/hosted-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";

test(
  "a deployment leaves the account free while GitHub answers",
  { timeout: 120000 },
  async () => {
    const f = await pageFixture();
    const before = { ...process.env };
    Object.assign(process.env, {
      GITHUB_APP_ID: "1234",
      GITHUB_APP_PRIVATE_KEY: generateKeyPairSync("rsa", {
        modulusLength: 2048,
      }).privateKey.export({ type: "pkcs8", format: "pem" }),
    });
    for (const name of missingServices()) process.env[name] = "local-test";
    const owner = person();
    const store = new PostgresStore(owner, f.pool);
    const transport = globalThis.fetch;
    const locked: boolean[] = [];
    let during: undefined | (() => Promise<unknown>);
    let refused = false;
    globalThis.fetch = async (input, init) => {
      const url = new URL(new Request(input, init).url);
      if (url.hostname === "api.openai.com")
        return Response.json({
          id: url.pathname.split("/").at(-1),
          object: "model",
        });
      assert.equal(url.hostname, "api.github.com");
      assert.equal(url.pathname, "/repos/acme/shop");
      const { rows } = await f.db.pool.query(
        "SELECT NOT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked",
        [owner],
      );
      locked.push(rows[0].locked);
      if (!rows[0].locked) await during?.();
      return refused
        ? new Response("{}", { status: 404 })
        : Response.json({ id: 34, full_name: "acme/shop" });
    };
    try {
      const project = await store.insert(
        "project",
        projectSchema.parse({
          name: "Shop",
          origin: "https://shop.example.com",
        }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          mode: "vanilla",
          execution: "openai_hosted",
          task: "Check the shop.",
          maxCostCents: 500,
        }),
      );
      await f.pool.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [owner, seal("sk-test-key", `${owner}:openai`)],
      );
      await f.pool.query(
        `INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box)
         VALUES($1,12,'acme',99,$2)`,
        [owner, seal("user-token", `${owner}:12:github:access`)],
      );
      const rule = randomUUID();
      await f.pool.query(
        `INSERT INTO lux_deployment_rules(id,owner,installation_id,repository_id,repository_name,agent_id,enabled,max_runs_per_day)
         VALUES($1,$2,12,34,'acme/shop',$3,false,20)`,
        [rule, owner, agent.id],
      );
      const turnOn = () =>
        f.open(`/deployments/github/rules/${rule}`, {
          actor: owner,
          owner,
          method: "PUT",
          body: { enabled: true },
        });
      const enabled = async (value?: boolean) =>
        (
          await f.pool.query(
            value === undefined
              ? "SELECT enabled FROM lux_deployment_rules WHERE id=$1"
              : `UPDATE lux_deployment_rules SET enabled=${value} WHERE id=$1 RETURNING enabled`,
            [rule],
          )
        ).rows[0].enabled as boolean;

      // Turning a rule on.
      during = () =>
        f.pool.query(
          "UPDATE lux_deployment_rules SET repository_id=35 WHERE id=$1",
          [rule],
        );
      await assert.rejects(turnOn(), { status: 409 });
      assert.equal(await enabled(), false);
      during = () =>
        store.update("agent", agent.id, { maxCostCents: undefined });
      await f.pool.query(
        "UPDATE lux_deployment_rules SET repository_id=34 WHERE id=$1",
        [rule],
      );
      await assert.rejects(turnOn(), /cost limit/);
      assert.equal(await enabled(), false);
      during = undefined;
      await store.update("agent", agent.id, { maxCostCents: 500 });
      refused = true;
      await assert.rejects(turnOn());
      assert.equal(await enabled(), false);
      refused = false;
      assert.equal((await turnOn()).status, 200);
      assert.equal(await enabled(), true);
      assert.deepEqual(locked, [false, false, false, false]);

      // A new deployment.
      const deploy = async (id: number) => {
        await receiveGithubWebhook(
          new PostgresStore("__github__", f.pool),
          "deployment_status",
          {
            installation: { id: 12 },
            repository: { id: 34, full_name: "acme/shop" },
            deployment: { id, environment: "Production" },
            deployment_status: { id, state: "success" },
          },
        );
        const { rows } = await f.pool.query(
          "SELECT result,reason,run_id FROM lux_deployment_events WHERE rule_id=$1 AND deployment_id=$2",
          [rule, id],
        );
        return rows[0];
      };
      const runs = async () => (await store.list("run")).length;
      locked.length = 0;
      const first = await deploy(1);
      assert.equal(first.result, "queued", first.reason);
      assert.equal(await runs(), 1);
      assert.deepEqual(await deploy(1), first);
      assert.equal(await runs(), 1);
      assert.deepEqual(locked, [false]);

      refused = true;
      const denied = await deploy(2);
      assert.equal(denied.result, "skipped");
      assert(denied.reason);
      refused = false;
      during = () => enabled(false);
      assert.equal(await deploy(3), undefined);
      during = () =>
        store.update("agent", agent.id, { maxCostCents: undefined });
      await enabled(true);
      assert.match((await deploy(4)).reason, /cost limit/);
      during = undefined;
      await store.update("agent", agent.id, { maxCostCents: 500 });
      assert.equal(await runs(), 1);

      // A saved event that is due starts later, from the dispatcher.
      await f.pool.query(
        `INSERT INTO lux_deployment_events(rule_id,deployment_id,status_id,result,next_attempt_at,retry_agent_id,retry_installation_id,retry_repository)
         VALUES($1,5,5,'pending',now(),$2,12,'acme/shop')`,
        [rule, agent.id],
      );
      await store.update("run", first.run_id, { state: "completed" });
      const asked = locked.length;
      await retryDeployments(Date.now() + 10000);
      const retried = (
        await f.pool.query(
          "SELECT result,reason FROM lux_deployment_events WHERE deployment_id=5",
        )
      ).rows[0];
      assert.equal(retried.result, "queued", retried.reason);
      assert.equal(await runs(), 2);
      assert.equal(locked.length, asked + 1);
      assert(!locked.includes(true));

      // The daily limit is reached, so GitHub isn't asked.
      await f.pool.query(
        "UPDATE lux_deployment_rules SET max_runs_per_day=2 WHERE id=$1",
        [rule],
      );
      assert.match((await deploy(6)).reason, /Daily/);
      assert.equal(locked.length, asked + 1);

      // The deployment watches the shop, but the agent reads another repo.
      for (const run of await store.active())
        await store.update("run", run.id, { state: "completed" });
      const target = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://github.com/acme/tools" }),
      );
      const create = (branch?: string) =>
        store.insert(
          "agent",
          agentSchema.parse({
            projectId: target.id,
            branch,
            maxCostCents: 100,
          }),
        );
      const investigation = await create();
      await f.pool.query(
        "UPDATE lux_deployment_rules SET agent_id=$2,max_runs_per_day=20 WHERE id=$1",
        [rule, investigation.id],
      );
      publicGithub({ "acme/tools": ["main", "next"] });
      const git = globalThis.fetch;
      const reads: boolean[] = [];
      globalThis.fetch = async (input, init) => {
        if (new URL(new Request(input, init).url).hostname === "github.com") {
          const { rows } = await f.db.pool.query(
            "SELECT NOT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked",
            [owner],
          );
          reads.push(rows[0].locked);
        }
        return git(input, init);
      };
      const runner = new Runner(store);
      const main = await runner.startRun((await create("main")).id);
      const pending = await deploy(7);
      assert.equal(pending.result, "pending", pending.reason);
      assert.equal(pending.run_id, null);
      assert.deepEqual(await deploy(7), pending);
      assert.equal(await runs(), 3);
      const retry = async (id: number) => {
        await f.pool.query(
          "UPDATE lux_deployment_events SET next_attempt_at=now() WHERE rule_id=$1 AND deployment_id=$2 AND result='pending'",
          [rule, id],
        );
        await retryDeployments(Date.now() + 10000);
        return deploy(id);
      };
      assert.deepEqual(await retry(7), pending);
      await store.update("run", main.id, { state: "completed" });
      const started = await retry(7);
      assert.equal(started.result, "queued", started.reason);
      const run = await store.get("run", started.run_id);
      assert.equal(run.deployment?.deploymentId, 7);
      assert.equal(run.investigation?.branch, "main");
      assert.deepEqual(await retry(7), started);
      assert.equal(await runs(), 4);
      await store.update("run", run.id, { state: "completed" });
      await runner.startRun((await create("next")).id);
      const independent = await deploy(8);
      assert.equal(independent.result, "queued", independent.reason);
      assert.equal(await runs(), 6);
      assert.deepEqual(reads, [false, false, false, false]);

      // Deployments during this agent's own run never start repeats.
      const own = await Promise.all([9, 10, 11].map(deploy));
      for (const result of own)
        assert.deepEqual(result, {
          result: "skipped",
          reason: "This agent already has an unfinished run.",
          run_id: null,
        });
      for (const active of await store.active())
        await store.update("run", active.id, { state: "completed" });
      assert.deepEqual(await retry(9), own[0]);
      assert.equal(await runs(), 6);

      // Concurrent, repeated and out-of-order deliveries for a busy branch
      // keep just the newest deployment. Only a start counts toward the cap.
      const blocker = await runner.startRun((await create("main")).id);
      await f.pool.query(
        "UPDATE lux_deployment_rules SET max_runs_per_day=5 WHERE id=$1",
        [rule],
      );
      await Promise.all([12, 14, 14].map(deploy));
      const replaced = {
        result: "skipped",
        reason: "A newer deployment replaced this one.",
        run_id: null,
      };
      assert.deepEqual(await deploy(13), replaced);
      assert.deepEqual(await deploy(12), replaced);
      assert.deepEqual(await retry(14), pending);
      assert.equal(await runs(), 7);
      await store.update("run", blocker.id, { state: "completed" });
      const latest = await retry(14);
      assert.equal(latest.result, "queued", latest.reason);
      assert.equal(
        (await store.get("run", latest.run_id)).deployment?.deploymentId,
        14,
      );
      assert.deepEqual(await retry(12), replaced);
      assert.deepEqual(await retry(13), replaced);
      assert.deepEqual(await retry(14), latest);
      assert.equal(await runs(), 8);
      await store.update("run", latest.run_id, { state: "completed" });
      assert.match((await deploy(15)).reason, /Daily/);

      // The event cannot keep renewing a wait forever.
      await f.pool.query(
        "UPDATE lux_deployment_rules SET max_runs_per_day=20 WHERE id=$1",
        [rule],
      );
      await runner.startRun((await create("main")).id);
      assert.equal((await deploy(16)).result, "pending");
      await f.pool.query(
        "UPDATE lux_deployment_events SET created_at=now()-interval '25 hours' WHERE rule_id=$1 AND deployment_id=16",
        [rule],
      );
      const expired = await retry(16);
      assert.equal(expired.result, "skipped");
      assert.match(expired.reason, /overlaps/);
      assert.equal(await runs(), 9);
    } finally {
      globalThis.fetch = transport;
      for (const name of Object.keys(process.env))
        if (!(name in before)) delete process.env[name];
      await f.close();
    }
  },
);
