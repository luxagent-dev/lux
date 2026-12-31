// Failures: a slow answer from GitHub for one customer holds up every other
// customer's pull request checks; one customer's checks run together or out of
// order; a check runs twice; more run than allowed; one starts after the
// deadline; a failure stops the others.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { PostgresStore } from "../src/postgres.ts";
import { advancePreviewChecks } from "../src/preview-checks.ts";
import { seal } from "../src/secrets.ts";

test(
  "pull request checks of several customers go on together",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    for (const method of ["log", "info", "warn", "error"] as const)
      t.mock.method(console, method, () => {});
    const busy = new Map<string, number>();
    let most = 0,
      mostEach = 0,
      down = "";
    const asked: string[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        assert.equal(url.hostname, "api.github.com");
        if (url.pathname === "/repos/acme/shop")
          return Response.json({ id: 34, full_name: "acme/shop" });
        const customer = request.headers
          .get("authorization")!
          .replace("Bearer ", "");
        const sha = url.pathname.match(
          /\/commits\/([a-f0-9]{40})\/pulls$/,
        )![1]!;
        asked.push(sha);
        busy.set(customer, (busy.get(customer) ?? 0) + 1);
        mostEach = Math.max(mostEach, busy.get(customer)!);
        most = Math.max(
          most,
          [...busy.values()].reduce((a, b) => a + b, 0),
        );
        await new Promise((done) => setTimeout(done, 60));
        busy.set(customer, busy.get(customer)! - 1);
        if (customer === down) return new Response("{}", { status: 503 });
        // Lux does not test forks, so each check ends after this answer.
        return Response.json([
          {
            number: 7,
            title: "Change the cart",
            body: "",
            state: "open",
            draft: false,
            html_url: "https://github.com/acme/shop/pull/7",
            created_at: "2026-12-01T00:00:00Z",
            user: { login: "maya" },
            head: {
              sha,
              ref: "cart",
              repo: { id: 99, full_name: "maya/shop" },
            },
            base: { ref: "main", repo: { id: 34, full_name: "acme/shop" } },
          },
        ]);
      },
    );
    let deployments = 0;
    const customer = async (index: number) => {
      const owner = person();
      const store = new PostgresStore(owner, f.pool);
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: `https://shop${index}.example.com` }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          mode: "vanilla",
          execution: "openai_hosted",
          maxCostCents: 100,
        }),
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
      const rule = randomUUID();
      await f.pool.query(
        `INSERT INTO lux_deployment_rules(id,owner,installation_id,repository_id,repository_name,agent_id,environment,enabled,max_runs_per_day)
         VALUES($1,$2,$3,34,'acme/shop',$4,'preview',true,20)`,
        [rule, owner, 100 + index, agent.id],
      );
      return {
        owner,
        token,
        check: async (minutesAgo: number) => {
          const sha = (++deployments).toString(16).padStart(40, "0");
          await f.pool.query(
            `INSERT INTO lux_preview_checks(id,owner,rule_id,repository,deployment_id,sha,preview_origin,created_at)
             VALUES($1,$2,$3,'acme/shop',$4,$5,'https://preview.example.com',now()-$6*interval '1 minute')`,
            [randomUUID(), owner, rule, deployments, sha, minutesAgo],
          );
          return sha;
        },
      };
    };
    const states = async () =>
      Object.fromEntries(
        (
          await f.pool.query("SELECT sha,state,reason FROM lux_preview_checks")
        ).rows.map(({ sha, state, reason }) => [
          sha,
          `${state} ${reason ?? ""}`,
        ]),
      );
    const soon = () => Date.now() + 20000;
    try {
      const all = [];
      for (let index = 0; index < 5; index++) all.push(await customer(index));
      const first = await all[0]!.check(50);
      const second = await all[0]!.check(40);
      const third = await all[0]!.check(30);
      const others = [];
      for (const one of all.slice(1)) others.push(await one.check(10));
      assert.equal(await advancePreviewChecks(10, Date.now() - 1), 0);
      assert.equal(asked.length, 0);
      down = all[2]!.token;
      assert.equal(await advancePreviewChecks(10, soon()), 7);
      assert.equal(asked.length, 7);
      assert.equal(new Set(asked).size, 7);
      assert.equal(most, 3);
      assert.equal(mostEach, 1);
      assert.deepEqual(
        asked.filter((sha) => [first, second, third].includes(sha)),
        [first, second, third],
      );
      const after = await states();
      const unanswered = others.splice(1, 1)[0]!;
      for (const sha of [first, second, third, ...others])
        assert.match(after[sha], /^skipped .*fork/, JSON.stringify(after));
      assert.match(after[unanswered], /^waiting/);
      assert.equal(await advancePreviewChecks(10, soon()), 0);

      // One customer's second check waits for the first, then runs too.
      asked.length = 0;
      const pair = [await all[4]!.check(9), await all[4]!.check(8)];
      assert.equal(await advancePreviewChecks(10, soon()), 2);
      assert.deepEqual(asked, pair);

      // Two workers share the work and never do a check twice.
      down = "";
      asked.length = 0;
      for (const one of all) await one.check(5);
      const counts = await Promise.all([
        advancePreviewChecks(10, soon()),
        advancePreviewChecks(10, soon()),
      ]);
      assert.equal(counts[0] + counts[1], 5);
      assert.equal(new Set(asked).size, 5);
      assert.equal(asked.length, 5);

      for (const one of all) await one.check(4);
      assert.equal(await advancePreviewChecks(2, soon()), 2);
      assert.equal(asked.length, 7);
    } finally {
      await f.close();
    }
  },
);
