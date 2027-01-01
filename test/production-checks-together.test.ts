// Failures: a slow answer from GitHub for one customer holds up every other
// customer's fix check; one customer's checks start together or twice; a
// customer without access stops the others; a check starts for a repository that
// moved, or after the deadline.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import {
  receiveGithubWebhook,
  retryDeployments,
} from "../src/github-deployments.ts";
import { missingServices } from "../src/hosted-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";
import { workTogether } from "./work-together.ts";

test("fix checks of several customers start together after a deployment", async (t) => {
  const f = await pageFixture();
  for (const name of missingServices()) process.env[name] = "local-test";
  for (const method of ["warn", "error"] as const)
    t.mock.method(console, method, () => {});
  const environment = "production";
  const repositories = [
    [34, "acme/shop"],
    [35, "acme/tools"],
  ] as const;
  const answers = workTogether();
  const busy = new Map<string, number>();
  const asked: string[] = [];
  let mostEach = 0,
    refused = "",
    moved = "";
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
      assert.equal(url.hostname, "api.github.com");
      const [id, full_name] = repositories.find(
        ([, name]) => url.pathname === `/repos/${name}`,
      )!;
      const token = request.headers.get("authorization")!.slice(7);
      asked.push(token);
      busy.set(token, (busy.get(token) ?? 0) + 1);
      mostEach = Math.max(mostEach, busy.get(token)!);
      await answers.work();
      busy.set(token, busy.get(token)! - 1);
      return token === refused
        ? new Response("{}", { status: 404 })
        : Response.json({ id: token === moved ? 99 : id, full_name });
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
         VALUES($1,$2,$3,$6,$7,$4,$5,true,20)`,
        [
          rule,
          owner,
          installation,
          agent.id,
          environment,
          ...repositories[at]!,
        ],
      );
      rules.push({ project, agent, repository: repositories[at]! });
    }
    return { owner, store, token, rules, installation };
  };

  const merge = "d".repeat(40);
  const github = (type: string, body: object) =>
    receiveGithubWebhook(new PostgresStore("__github__", f.pool), type, body);
  let pulls = 0;
  // Merges a fix and deploys it while the customer's agent is at work, so its
  // check has to wait.
  const deployFix = async (one: Awaited<ReturnType<typeof customer>>) => {
    const findings = [];
    for (const { project, agent, repository } of one.rules) {
      const [repositoryId, full_name] = repository;
      const source = await f.save(
        "run",
        {
          projectId: project.id,
          agentId: agent.id,
          execution: "openai_hosted",
          state: "completed",
          snapshot: { project, agent },
        },
        one.owner,
      );
      const finding = await f.save(
        "finding",
        {
          projectId: project.id,
          runId: source,
          status: "confirmed",
          title: "Cart price",
          expected: "$42",
          actual: "$43",
          surface: project.origin,
          steps: ["Open cart"],
        },
        one.owner,
      );
      const number = ++pulls;
      const fix = await f.save(
        "run",
        {
          state: "completed",
          repair: { findingId: finding, repository: full_name, revision: 1 },
          repairResult: { number, commit: "a".repeat(40) },
        },
        one.owner,
      );
      await one.store.recordPublication(
        await one.store.get("run", fix),
        number * 100,
      );
      const now = new Date().toISOString();
      await github("pull_request", {
        action: "closed",
        installation: { id: one.installation },
        repository: { id: repositoryId, full_name, default_branch: "main" },
        pull_request: {
          id: number * 100,
          number,
          merged: true,
          merged_at: now,
          merge_commit_sha: merge,
          head: { sha: "a".repeat(40) },
          base: { ref: "main", repo: { full_name } },
        },
      });
      findings.push(finding);
    }
    const id = one.installation;
    for (const { repository } of one.rules) {
      const [repositoryId, full_name] = repository;
      const created_at = new Date(Date.now() + 1000).toISOString();
      await github("deployment_status", {
        installation: { id },
        repository: { id: repositoryId, full_name },
        deployment: { id, environment: "Production", sha: merge, created_at },
        deployment_status: { id, state: "success", created_at },
      });
    }
    for (const run of await one.store.active())
      await one.store.update("run", run.id, { state: "completed" });
    return findings;
  };
  const checks = async () =>
    (
      await f.pool.query(
        `SELECT data->'nativeCheck'->>'findingId' AS id FROM lux_records
         WHERE kind='run' AND data ? 'nativeCheck' ORDER BY sequence`,
      )
    ).rows.map(({ id }) => id as string);
  // The dispatcher holds one connection while it works.
  const held = await f.pool.connect();
  try {
    await f.pool.query(
      "INSERT INTO lux_platform_limits(owner,concurrent_runs) VALUES('__platform__',50) ON CONFLICT(owner) DO UPDATE SET concurrent_runs=50",
    );

    const all = [];
    for (let index = 0; index < 5; index++)
      all.push(await customer(index, 20 + index, index ? 1 : 2));
    const findings = [];
    for (const one of all) findings.push(await deployFix(one));
    // The customer with two checks comes first.
    await f.pool.query(
      `UPDATE lux_deployment_events SET fix_attempt_at=now()-interval '1 hour'
       WHERE rule_id IN (SELECT id FROM lux_deployment_rules WHERE owner<>$1)`,
      [all[0]!.owner],
    );
    assert.deepEqual(await checks(), []);
    asked.length = mostEach = 0;
    await retryDeployments(Date.now() - 1);
    assert.deepEqual(asked, []);

    refused = all[3]!.token;
    moved = all[4]!.token;
    answers.expect(3);
    await retryDeployments(Date.now() + 20000);
    assert.equal(answers.most, 3);
    assert.equal(mostEach, 1);
    assert.equal(asked.length, 6);
    const started = await checks();
    for (const index of [1, 2]) assert(started.includes(findings[index]![0]!));
    for (const index of [3, 4]) assert(!started.includes(findings[index]![0]!));
    // One customer's agents share the limit of runs at once.
    assert(findings[0]!.some((id) => started.includes(id)));

    await retryDeployments(Date.now() + 20000);
    const again = await checks();
    assert.equal(new Set(again).size, again.length);
  } finally {
    held.release();
    await f.close();
  }
});
