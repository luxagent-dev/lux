// Failures: posting a preview check's result asks GitHub who is signed in, and
// only then for the comments; a second comment is added though one is there;
// someone else's copy of the comment is changed; a comment on a later page is
// missed; a failed answer posts, or counts as posted.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { PostgresStore } from "../src/postgres.ts";
import { advancePreviewChecks } from "../src/preview-checks.ts";
import { previewMarker } from "../src/preview-report.ts";
import { seal } from "../src/secrets.ts";
import { workTogether } from "./work-together.ts";

test("a preview result is posted after one wait for GitHub", async (t) => {
  const f = await pageFixture();
  for (const method of ["log", "info", "warn", "error"] as const)
    t.mock.method(console, method, () => {});
  const environment = "preview";
  const answers = workTogether();
  let asked: string[] = [],
    comments: { id: number; body: string; user: { login: string } }[] = [],
    down = "";
  const written: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      assert.equal(url.hostname, "api.github.com");
      const page = Number(url.searchParams.get("page"));
      const name = url.pathname.replace("/repos/acme/shop/issues", "");
      asked.push(`${request.method} ${name}${page ? ` ${page}` : ""}`);
      if (request.method !== "GET") {
        assert.equal(answers.open, 0, "Something was still being asked.");
        written.push((await request.json()).body);
        const id = Number(name.match(/comments\/(\d+)$/)?.[1] ?? 900);
        return Response.json({
          id,
          html_url: `https://github.com/acme/shop/pull/7#issuecomment-${id}`,
          body: written.at(-1),
          user: { login: "maya" },
        });
      }
      await answers.work();
      if (down && name.endsWith(down))
        return new Response("{}", { status: 503 });
      return Response.json(
        name === "/user"
          ? { login: "maya" }
          : comments.slice((page - 1) * 100, page * 100),
      );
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
  try {
    const one = await customer(0, 12);
    const { rule } = one.rules[0]!;
    const marker = previewMarker(rule);
    const other = (id: number, body = "Looks good", login = "sam") => ({
      id,
      body,
      user: { login },
    });
    const post = async () => {
      asked = [];
      const run = await f.save("run", { state: "completed" }, one.owner);
      const id = randomUUID();
      await f.pool.query(
        `INSERT INTO lux_preview_checks(id,owner,rule_id,repository,deployment_id,sha,preview_origin,pull_number,state,reason,run_id)
         VALUES($1,$2,$3,'acme/shop',$4,$5,'https://preview.example.com',7,'reporting',$6,$7)`,
        [
          id,
          one.owner,
          rule,
          ++deployments,
          deployments.toString(16).padStart(40, "0"),
          `${marker}\n\n### Result ${deployments}`,
          run,
        ],
      );
      await advancePreviewChecks(10, Date.now() + 20000);
      return (
        await f.pool.query("SELECT * FROM lux_preview_checks WHERE id=$1", [id])
      ).rows[0];
    };
    answers.expect(2);
    const first = await post();
    assert.equal(first.state, "reported", first.reason);
    assert.equal(first.comment_id, "900");
    assert.equal(answers.most, 2);
    assert.deepEqual(asked.slice(0, 2).toSorted(), [
      "GET /7/comments 1",
      "GET /user",
    ]);
    assert.deepEqual(asked.slice(2), ["POST /7/comments"]);
    assert.match(written[0]!, /### Result 1/);

    // Lux changes its own comment, wherever it is, and no copy of it.
    comments = [
      other(1, marker),
      ...Array.from({ length: 120 }, (_, at) => other(at + 2)),
      other(500, marker + " old", "maya"),
    ];
    assert.equal((await post()).comment_id, "500");
    assert.deepEqual(asked.slice(2), [
      "GET /7/comments 2",
      "PATCH /comments/500",
    ]);
    comments = [other(1, marker), other(7, marker, "maya")];
    assert.equal((await post()).comment_id, "7");
    assert.deepEqual(asked.slice(2), ["PATCH /comments/7"]);

    written.length = 0;
    for (down of ["/user", "/comments"]) {
      const waiting = await post();
      assert.equal(waiting.state, "reporting");
      assert.equal(waiting.attempts, 1);
    }
    assert.deepEqual(written, []);
  } finally {
    await f.close();
  }
});
