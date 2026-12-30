// Failures: a preview check page asks for its run, bugs, pictures, commits and
// cost one after another; a bug found here isn't shown as fixed by a later
// commit; an earlier bug has the wrong state; a dismissed bug, another pull
// request's commits or another account's check show; a check whose run is gone,
// or that has none yet, doesn't open.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";

test(
  "a preview check page asks for its parts together",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    try {
      await f.pool.query(
        `INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box)
         VALUES($1,12,'acme',1,'box')`,
        [f.workspace],
      );
      const rule = randomUUID();
      await f.pool.query(
        `INSERT INTO lux_deployment_rules(id,owner,installation_id,repository_id,repository_name,agent_id,environment)
         VALUES($1,$2,12,34,'acme/shop',$3,'preview')`,
        [rule, f.workspace, randomUUID()],
      );
      const project = await f.save("project", {
        name: "Shop",
        origin: "https://shop.example.com",
      });
      const run = () =>
        f.save("run", {
          agentId: randomUUID(),
          state: "completed",
          phase: "explore",
          execution: "openai_hosted",
          deadline: Date.now(),
          completedAt: new Date().toISOString(),
          previewReport: {
            tested: [{ flow: "Pay", result: "bug" }],
            notTested: [],
          },
          snapshot: {
            project: { id: project, origin: "https://shop.example.com" },
            agent: { maxCostCents: 500 },
          },
        });
      const bug = (runId: string, title: string, status = "confirmed") =>
        f.save("finding", {
          runId,
          projectId: project,
          title,
          severity: "high",
          status,
          surface: "/",
          expected: "e",
          actual: "a",
          steps: "Pay",
          basis: "b",
          evidenceIds: [],
          fingerprint: randomUUID(),
        });
      let deployment = 0;
      const check = async (values: {
        pull?: number;
        run?: string;
        result?: object;
        context?: object;
      }) => {
        const id = randomUUID();
        const at = ++deployment;
        await f.pool.query(
          `INSERT INTO lux_preview_checks(id,owner,rule_id,repository,deployment_id,sha,preview_origin,pull_number,pull_title,state,run_id,result,context,created_at)
           VALUES($1,$2,$3,'acme/shop',$4,$5,'https://preview.example.com',$6,'Pay',$7,$8,$9,$10,now()+$11*interval '1 second')`,
          [
            id,
            f.workspace,
            rule,
            at,
            String(at).repeat(40).slice(0, 40),
            values.pull ?? 7,
            values.run ? "reported" : "waiting",
            values.run ?? null,
            values.result ?? null,
            values.context ?? null,
            at,
          ],
        );
        return id;
      };
      const result = (earlier: object[] = []) => ({
        finished: true,
        bugs: 1,
        works: 0,
        notTested: 0,
        earlier,
      });
      const old = await run();
      const before = await bug(old, "Old and fixed");
      const still = await bug(old, "Old and open");
      await check({ run: old, result: result() });
      const main = await run();
      const here = await bug(main, "Found here");
      const later = await bug(main, "Fixed later");
      await bug(main, "Dismissed", "rejected");
      const picture = await f.save("evidence", {
        runId: main,
        phase: "explore",
        kind: "browser",
        contextId: "customer",
        action: { action: "screenshot" },
        observation: { url: "https://shop.example.com/", hasScreenshot: true },
      });
      const id = await check({
        run: main,
        result: result([
          { id: before, status: "fixed" },
          { id: still, status: "still_failing" },
        ]),
      });
      const last = await run();
      await check({
        run: last,
        result: result([{ id: later, status: "fixed" }]),
      });
      await check({ run: await run(), pull: 8, result: result() });
      const path = (value: string) =>
        `/deployments/github/preview-checks/${value}`;

      const read = await f.waits(t, path(id));
      assert.equal(read.result.status, 200);
      const page = await read.result.json();
      const states = Object.fromEntries(
        page.bugs.map((item: { id: string; state: string }) => [
          item.id,
          item.state,
        ]),
      );
      assert.deepEqual(states, {
        [here]: "open",
        [later]: "fixed",
        [before]: "fixed",
        [still]: "open",
      });
      assert.deepEqual(
        page.commits.map((item: { sha: string }) => item.sha[0]),
        ["3", "2", "1"],
      );
      assert.equal(
        page.bugs.find((item: { id: string }) => item.id === later).fixed
          .sha[0],
        "3",
      );
      assert.deepEqual(page.tests.tested, [{ flow: "Pay", result: "bug" }]);
      assert.equal(page.cost.limitMicros, 5000000);
      assert(JSON.stringify(page.latest).includes(picture));
      assert(read.waits <= 9, `${read.waits} waits`);

      // The run's own address opens the same page.
      assert.equal((await (await f.open(path(main))).json()).id, id);
      const waiting = await check({
        context: { earlierFindings: [{ id: still }] },
      });
      const early = await (await f.open(path(waiting))).json();
      assert.deepEqual(
        early.bugs.map((item: { state: string }) => item.state),
        ["checking"],
      );
      assert.deepEqual([early.latest, early.cost], [[], undefined]);
      const gone = await check({ run: randomUUID(), result: result() });
      const empty = await (await f.open(path(gone))).json();
      assert.deepEqual([empty.bugs, empty.latest], [[], []]);
      const other = person();
      await assert.rejects(f.open(path(id), { actor: other, owner: other }), {
        status: 404,
      });
    } finally {
      t.mock.restoreAll();
      await f.close();
    }
  },
);
