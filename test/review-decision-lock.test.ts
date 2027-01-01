// Failures: nothing else in the account can save while GitHub answers for a
// review decision; two decisions on one pull request run at once, so feedback is
// posted twice; a decision waits for one on another pull request; many decisions
// at once use every database connection and wait forever; a refused decision
// keeps its lock; a decision from someone without access reaches GitHub.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { seal } from "../src/secrets.ts";

test(
  "a review decision leaves the account free while GitHub answers",
  { timeout: 120000 },
  async () => {
    const f = await pageFixture();
    const transport = globalThis.fetch;
    const sha = "a".repeat(40);
    const comments = new Map<number, { body: string; user: object }[]>();
    const locked: boolean[] = [];
    let requests = 0,
      deciding = new Map<number, number>(),
      most = { one: 0, all: 0 },
      during: undefined | (() => Promise<unknown>);
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      assert.equal(url.hostname, "api.github.com");
      requests++;
      const path = url.pathname;
      if (path === "/user/installations/42/repositories")
        return Response.json({
          total_count: 1,
          repositories: [{ id: 1, full_name: "owner/repo" }],
        });
      // Another check here, or the change below, can hold the lock for a moment.
      let held = true;
      for (let attempt = 0; held && attempt < 20; attempt++) {
        if (attempt) await new Promise((resolve) => setTimeout(resolve, 10));
        held = (
          await f.db.pool.query(
            "SELECT NOT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS held",
            [f.workspace],
          )
        ).rows[0].held;
      }
      locked.push(held);
      const work = during;
      during = undefined;
      if (!held) await work?.();
      if (path === "/repos/owner/repo")
        return Response.json({
          default_branch: "main",
          permissions: { push: true },
          allow_squash_merge: true,
        });
      if (path === "/user") return Response.json({ login: "human" });
      const number = Number(path.match(/\/(?:pulls|issues)\/(\d+)/)![1]);
      if (path.endsWith("/comments")) {
        const saved = comments.get(number) ?? [];
        comments.set(number, saved);
        if (request.method === "GET") return Response.json(saved);
        await new Promise((resolve) => setTimeout(resolve, 20));
        saved.push({
          body: (await request.json()).body,
          user: { login: "human" },
        });
        deciding.set(number, deciding.get(number)! - 1);
        return Response.json(saved.at(-1));
      }
      deciding.set(number, (deciding.get(number) ?? 0) + 1);
      most.one = Math.max(most.one, deciding.get(number)!);
      most.all = Math.max(
        most.all,
        [...deciding.values()].reduce((a, b) => a + b, 0),
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      return Response.json({
        number,
        id: number * 100,
        html_url: `https://github.com/owner/repo/pull/${number}`,
        created_at: "2026-10-27T00:00:00Z",
        state: "open",
        draft: false,
        title: "Keep blue selected",
        head: { sha },
        base: { ref: "main", repo: { full_name: "owner/repo" } },
        body: "",
        user: { login: "lux" },
      });
    };
    try {
      await f.pool.query(
        "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,42,'owner',1,$2)",
        [f.workspace, seal("token", `${f.workspace}:42:github:access`)],
      );
      const decide = (number: number, data = {}, options = {}) =>
        f.open("/reviews/decision", {
          method: "POST",
          body: {
            installationId: 42,
            repository: "owner/repo",
            number,
            sha,
            action: "changes",
            feedback: "Keep blue after paste",
            requestId: randomUUID(),
            ...data,
          },
          ...options,
        });
      let renamed = 0;
      const projectId = await f.save("project", { name: "Shop" });
      const numbers = Array.from({ length: 8 }, (_, index) => index + 20);
      const source = await f.save("run", { state: "completed" });
      for (const number of [7, 8, ...numbers]) {
        const findingId = await f.save("finding", {
          runId: source,
          projectId,
          status: "confirmed",
        });
        const run = await f.save("run", {
          state: "completed",
          repair: { findingId, repository: "owner/repo", revision: 1 },
          repairResult: { number, commit: sha },
        });
        await f.store.recordPublication(
          await f.store.get("run", run),
          number * 100,
        );
      }
      during = async () => {
        await f.store.update("project", projectId, { name: "Renamed" });
        renamed++;
      };
      const requestId = randomUUID();
      const first = await decide(7, { requestId });
      assert.equal(first.status, 200);
      assert.deepEqual([...new Set(locked)], [false]);
      assert.equal(renamed, 1);
      assert.equal(comments.get(7)!.length, 1);

      // The same request sent again while the first one runs posts once.
      deciding = new Map();
      const again = randomUUID();
      const both = await Promise.all([
        decide(8, { requestId: again }),
        decide(8, { requestId: again }),
      ]);
      assert.deepEqual(
        both.map((response) => response.status),
        [200, 200],
      );
      assert.equal(comments.get(8)!.length, 1);

      // More decisions than the pool has connections.
      deciding = new Map();
      most = { one: 0, all: 0 };
      const many = await Promise.all(numbers.map((number) => decide(number)));
      assert(many.every((response) => response.status === 200));
      assert(most.all > 1, "Decisions on other pull requests waited");
      assert.equal(most.one, 1);

      await assert.rejects(decide(7, { sha: "b".repeat(40) }), {
        status: 409,
      });
      assert.equal((await decide(7, { requestId })).status, 200);
      assert.equal(comments.get(7)!.length, 1);

      const before = requests;
      const viewer = person();
      await f.join(viewer, "viewer");
      await assert.rejects(decide(7, {}, { actor: viewer }), { status: 403 });
      const outsider = person();
      await assert.rejects(
        decide(7, {}, { actor: outsider, owner: outsider }),
        { status: 403 },
      );
      await f.pool.query(
        "INSERT INTO lux_openai_keys(owner,value,validated,deleted_at) VALUES($1,'',false,now())",
        [f.workspace],
      );
      await assert.rejects(decide(7), { status: 403 });
      assert.equal(requests, before);
    } finally {
      globalThis.fetch = transport;
      await f.close();
    }
  },
);
