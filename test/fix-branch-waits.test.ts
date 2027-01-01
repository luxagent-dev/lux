// Failures: a new version of a fix, or the check of one that stopped while
// publishing, reads the branch and then the pull request; a base branch that
// moved is reported as a changed pull request; a changed pull request starts
// another version; a missing branch hides an open pull request; an unread answer
// counts as "nothing was published".
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture } from "./page-fixture.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { prepareRepair } from "../src/repair.ts";
import { settleRepair } from "../src/repair-settle.ts";
import { workTogether } from "./work-together.ts";

const base = "b".repeat(40),
  published = "c".repeat(40);

test("a fix's branch and pull request are read together", async () => {
  const f = await pageFixture();
  const answers = workTogether();
  let asked: string[] = [],
    baseSha = base,
    head: string | undefined = published,
    down = "";
  const pull = {
    number: 7,
    id: 700,
    title: "Fix the cart",
    created_at: "2026-10-27T00:00:00Z",
    html_url: "https://github.com/acme/shop/pull/7",
    state: "open",
    draft: true,
    body: `Checked at ${published}`,
    user: { login: "lux" },
    head: { sha: published, ref: "lux/fix-cart" },
    base: { ref: "main", repo: { full_name: "acme/shop" } },
  };
  let pulls = [pull];
  const api = async (path: string, method = "GET"): Promise<unknown> => {
    assert.equal(method, "GET");
    const name =
      path.replace("/repos/acme/shop", "").replace(/\?.*/, "") || "/";
    asked.push(name);
    // A failure comes before every other answer.
    if (down && name.startsWith(down)) throw new Error("GitHub is down.");
    await answers.work();
    if (name === "/")
      return {
        full_name: "acme/shop",
        default_branch: "main",
        permissions: { push: true },
      };
    if (name === "/git/ref/heads/main") return { object: { sha: baseSha } };
    if (name === "/git/matching-refs/heads/lux/fix-cart")
      return head
        ? [{ ref: "refs/heads/lux/fix-cart", object: { sha: head } }]
        : [];
    if (name === "/pulls/7") return pulls[0];
    assert.equal(name, "/pulls");
    return pulls;
  };
  const clear = () => {
    asked = [];
    return api;
  };
  try {
    const project = await f.store.insert(
      "project",
      projectSchema.parse({ origin: "https://shop.example.com" }),
    );
    await f.store.update("project", project.id, {
      repairSettings: {
        enabled: true,
        repository: "acme/shop",
        installationId: 42,
      } as never,
    });
    const agent = await f.store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, execution: "openai_hosted" }),
    );
    const source = await f.save("run", {
      state: "completed",
      execution: "openai_hosted",
      projectId: project.id,
      agentId: agent.id,
      snapshot: { project, agent },
    });
    const finding = () =>
      f.save("finding", {
        projectId: project.id,
        runId: source,
        status: "confirmed",
        title: "Cart price",
        expected: "$42",
        actual: "$43",
        steps: ["Open cart"],
      });
    const findingId = await finding();
    const plan = {
      findingId,
      repository: "acme/shop",
      branch: "lux/fix-cart",
      baseBranch: "main",
      baseSha: base,
      startSha: base,
      revision: 1,
    };
    await f.save("run", {
      state: "completed",
      repair: plan,
      repairResult: { number: 7, commit: published },
    });
    const next = () =>
      prepareRepair(
        f.store,
        { findingId, feedback: "Keep the price", sha: published },
        clear(),
      );
    answers.expect(1);
    const first = prepareRepair(
      f.store,
      { findingId: await finding() },
      clear(),
    );
    assert.equal((await first).repair.pullNumber, undefined);
    assert.deepEqual(asked, ["/", "/git/ref/heads/main"]);
    answers.expect(1);
    const version = (await next()).repair;
    assert.equal(answers.most, 2);
    assert.equal(version.pullNumber, 7);
    assert.equal(version.startSha, published);
    assert.equal(version.revision, 2);
    assert.equal(asked.length, 3);

    const changed = /The reviewed PR changed/;
    pulls = [{ ...pull, state: "closed" }];
    await assert.rejects(next(), changed);
    pulls = [{ ...pull, head: { sha: base, ref: "lux/fix-cart" } }];
    await assert.rejects(next(), changed);
    baseSha = "e".repeat(40);
    await assert.rejects(next(), /main changed/);
    down = "/pulls";
    await assert.rejects(next(), /main changed/);
    baseSha = base;
    down = "/git/ref";
    await assert.rejects(next(), /GitHub is down/);
    down = "/pulls";
    await assert.rejects(next(), /GitHub is down/);

    // A fix that stopped while publishing.
    const settle = async (data = {}) => {
      const id = await f.save("run", {
        state: "failed",
        completedAt: new Date(Date.now() - 3600000).toISOString(),
        repairPublishing: true,
        repairCommit: published,
        repair: { ...plan, findingId: randomUUID() },
        snapshot: { project, agent },
        ...data,
      });
      const settled = await settleRepair(
        f.store,
        await f.store.get("run", id),
        async () => clear(),
        "background",
      );
      return { ...settled, run: await f.store.get("run", id) };
    };
    down = "";
    pulls = [pull];
    answers.expect(1);
    const done = await settle();
    assert.equal(answers.most, 2);
    assert.equal(done.outcome, "published");
    assert.equal(done.run.repairResult?.commit, published);
    assert.deepEqual(asked.toSorted(), [
      "/",
      "/git/matching-refs/heads/lux/fix-cart",
      "/pulls",
    ]);
    head = undefined;
    assert.equal((await settle()).outcome, "needs_review");
    pulls = [];
    assert.equal((await settle()).outcome, "cleared");
    head = published;
    assert.equal((await settle()).outcome, "needs_review");
    for (down of ["/git/matching", "/pulls"]) {
      const unread = await settle();
      assert.equal(unread.outcome, "unavailable");
      assert.equal(unread.run.repairPublishing, true);
    }
  } finally {
    await f.close();
  }
});
