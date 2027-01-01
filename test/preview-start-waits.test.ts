// Failures: a check of a pull request asks GitHub one question after another
// before it starts; it starts though the repository moved, or for a fork or an
// older commit; the reason hides that access changed; a failed answer starts or
// ends the check; the run misses the changed files or earlier bugs.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { missingServices } from "../src/hosted-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { advancePreviewChecks } from "../src/preview-checks.ts";
import { seal } from "../src/secrets.ts";
import { workTogether } from "./work-together.ts";

test("a preview check starts after two GitHub answers", async (t) => {
  const f = await pageFixture();
  for (const name of missingServices()) process.env[name] = "local-test";
  for (const method of ["log", "info", "warn", "error"] as const)
    t.mock.method(console, method, () => {});
  const environment = "preview";
  const answers = workTogether();
  let asked: string[] = [],
    repositoryId = 34,
    pulls: (sha: string) => Response | object[] = (sha) => [pull(sha)],
    filesStatus = 200;
  const pull = (sha: string, repo = 34) => ({
    number: 7,
    title: "Change the cart",
    body: "",
    state: "open",
    draft: false,
    html_url: "https://github.com/acme/shop/pull/7",
    created_at: "2026-12-01T00:00:00Z",
    user: { login: "maya" },
    head: { sha, ref: "cart", repo: { id: repo, full_name: "acme/shop" } },
    base: { ref: "main", repo: { id: 34, full_name: "acme/shop" } },
  });
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(new Request(input, init).url);
      if (url.hostname === "api.openai.com")
        return Response.json({
          id: url.pathname.split("/").at(-1),
          object: "model",
        });
      assert.equal(url.hostname, "api.github.com");
      const commit = url.pathname.match(/commits\/([a-f0-9]{40})\/pulls$/)?.[1];
      asked.push(
        commit
          ? "pulls"
          : url.pathname.endsWith("/files")
            ? "files"
            : "repository",
      );
      const answer = commit && pulls(commit);
      // A failure comes before every other answer.
      if (answer instanceof Response) return answer;
      await answers.work();
      if (answer) return Response.json(answer);
      return url.pathname.endsWith("/files")
        ? Response.json(
            [
              {
                filename: "src/cart.ts",
                status: "modified",
                additions: 1,
                deletions: 1,
              },
            ],
            { status: filesStatus },
          )
        : Response.json({ id: repositoryId, full_name: "acme/shop" });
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

  let deployments = 0;
  const check = async (one: Awaited<ReturnType<typeof customer>>) => {
    asked = [];
    const id = randomUUID();
    await f.pool.query(
      `INSERT INTO lux_preview_checks(id,owner,rule_id,repository,deployment_id,sha,preview_origin)
       VALUES($1,$2,$3,'acme/shop',$4,$5,'https://preview.example.com')`,
      [
        id,
        one.owner,
        one.rules[0]!.rule,
        ++deployments,
        deployments.toString(16).padStart(40, "0"),
      ],
    );
    await advancePreviewChecks(10, Date.now() + 20000);
    return (
      await f.pool.query("SELECT * FROM lux_preview_checks WHERE id=$1", [id])
    ).rows[0];
  };
  try {
    await f.pool.query(
      "INSERT INTO lux_platform_limits(owner,concurrent_runs) VALUES('__platform__',50) ON CONFLICT(owner) DO UPDATE SET concurrent_runs=50",
    );

    const one = await customer(0, 12);
    await f.save(
      "finding",
      {
        projectId: one.rules[0]!.project.id,
        status: "confirmed",
        title: "Cart price",
        expected: "$42",
        actual: "$43",
        steps: ["Open cart"],
        surface: "https://old.example.com/cart",
        pullRequest: { repository: "acme/shop", number: 7 },
      },
      one.owner,
    );
    answers.expect(2);
    const started = await check(one);
    assert.equal(started.state, "running", started.reason);
    assert.equal(answers.most, 2);
    assert.deepEqual(asked.slice(0, 2).toSorted(), ["pulls", "repository"]);
    assert.deepEqual(asked.slice(2), ["files"]);
    assert.match(JSON.stringify(started.context), /src\/cart\.ts/);
    assert.equal(started.context.earlierFindings[0].path, "/cart");
    const run = await one.store.get("run", started.run_id);
    assert.equal(run.pullRequest?.number, 7);
    assert.equal(run.snapshot.project.origin, "https://preview.example.com");

    // Access that changed is the reason, whatever else went wrong.
    const two = await customer(1, 13);
    repositoryId = 35;
    pulls = () => new Response("{}", { status: 503 });
    const moved = await check(two);
    assert.equal(moved.state, "skipped");
    assert.match(moved.reason, /repository access changed/);
    repositoryId = 34;
    assert.equal((await check(two)).state, "waiting");
    pulls = () => [pull("f".repeat(40))];
    assert.match((await check(two)).reason, /newer commit/);
    pulls = (sha) => [pull(sha, 99)];
    assert.match((await check(two)).reason, /forks/);
    pulls = () => [];
    assert.match((await check(two)).reason, /no open pull request/);
    pulls = (sha) => [pull(sha)];
    filesStatus = 503;
    assert.equal((await check(two)).state, "waiting");
    assert.deepEqual(await two.store.list("run"), []);
  } finally {
    await f.close();
  }
});
