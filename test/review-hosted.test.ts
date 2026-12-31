import { withWorkspaceRequest } from "../src/workspace-request.ts";
import {
  checkMergedPull,
  productionRevision,
} from "../src/github-deployments.ts";
import {
  checkFixesAfterDeploy,
  markFindingFixed,
  findingFixStatus,
  settleFixRequest,
  verifyMergedPull,
} from "../src/fix-request.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { database, PostgresStore } from "../src/postgres.ts";
import { migrate } from "../scripts/migrate.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { seal } from "../src/secrets.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
// Failures: cross-owner installation use, repositories outside the installation,
// read-token writes, stale heads, duplicate feedback, unsafe media and byte ranges.
test(
  "review queue uses the production API, account-owned GitHub access, explicit review scope and bounded private media",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_/);
    Object.assign(process.env, {
      DATABASE_URL: url,
      APP_ORIGIN: "https://lux.example.test",
      LUX_RUNTIME: "hosted",
      LUX_CSRF_SECRET: "fixture",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    const pool = database();
    await migrate(pool);
    const owner = "review-test:" + randomUUID(),
      store = new PostgresStore(owner);
    const original = globalThis.fetch,
      sha = "a".repeat(40),
      calls: any[] = [],
      comments: any[] = [];
    const manifest =
      "```patch-review\n" +
      JSON.stringify({
        commit: sha,
        kind: "video",
        before: `https://raw.githubusercontent.com/owner/repo/${sha}/recordings/before.mp4`,
        after: `https://raw.githubusercontent.com/owner/repo/${sha}/recordings/after.mp4`,
        summary: "Keep blue selected",
        steps: ["Choose blue"],
      }) +
      "\n```";
    const pr = {
      number: 7,
      id: 700,
      node_id: "PR_700",
      html_url: "https://github.com/owner/repo/pull/7",
      created_at: "2026-10-27T00:00:00Z",
      state: "open",
      mergeable: true,
      mergeable_state: "clean",
      draft: false,
      title: "Keep blue selected",
      head: { sha },
      base: { ref: "main", repo: { full_name: "owner/repo" } },
      body: "Keep the selection.\n\n## Evidence\n\n<!--\n" + manifest + "\n-->",
      commits: 1,
      requested_reviewers: [{ login: "sam" }],
      requested_teams: [{ slug: "shop" }],
      user: { login: "lux" },
    };
    let pending = false,
      moved = false;
    const reviews: unknown[] = [];
    const mergePulls = new Map<
      string,
      typeof pr & {
        merged: boolean;
        merged_at?: string;
        merge_commit_sha?: string;
      }
    >();
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      assert(req.url.startsWith("https://api.github.com/"));
      assert.equal(
        req.headers.get("authorization"),
        "Bearer private-review-token",
      );
      const path = new URL(req.url).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ path, method: req.method, body });
      if (path === "/user/installations/42/repositories")
        return Response.json({
          total_count: 1,
          repositories: [{ id: 1, full_name: "owner/repo" }],
        });
      if (path === "/repos/owner/repo")
        return Response.json({
          id: 1,
          default_branch: "main",
          permissions: { push: true },
          allow_squash_merge: true,
        });
      if (path.endsWith("/compare/" + "d".repeat(40) + "..." + "b".repeat(40)))
        return Response.json({ status: "behind" });
      if (path.endsWith("/compare/" + "d".repeat(40) + "..." + "c".repeat(40)))
        return Response.json({ status: "ahead" });
      if (path === "/repos/owner/repo/pulls")
        return Response.json([
          pr,
          { ...pr, id: 300, number: 3, created_at: "2026-10-26T00:00:00Z" },
          { ...pr, number: 4, id: 400, user: { login: "someone" } },
          { ...pr, number: 5, id: 500 },
          { ...pr, number: 6, id: 600 },
          { ...pr, number: 8, body: "Code review only" },
          { ...pr, number: 9, body: "```patch-review\ninvalid\n```" },
          { ...pr, number: 10, head: { sha: "b".repeat(40) } },
        ]);
      if (path === "/graphql") {
        assert.deepEqual(body.variables, { id: pr.node_id });
        assert.match(body.query, /markPullRequestReadyForReview/);
        return Response.json({
          data: {
            markPullRequestReadyForReview: {
              pullRequest: { id: pr.node_id, isDraft: false, headRefOid: sha },
            },
          },
        });
      }
      if (mergePulls.has(path)) return Response.json(mergePulls.get(path));
      if (path === "/repos/owner/repo/pulls/25/merge") {
        assert.equal(req.method, "PUT");
        assert.equal(body.sha, sha);
        return Response.json({ merged: true, sha: "e".repeat(40) });
      }
      if (path === "/repos/owner/repo/pulls/7/merge")
        return Response.json({ merged: true });
      if (path === "/repos/owner/repo/pulls/7") return Response.json(pr);
      if (path.endsWith("/pulls/7/commits"))
        return Response.json([
          {
            sha,
            author: { login: "lux" },
            commit: {
              message: "Keep blue selected\n\nMore details",
              author: {
                name: "Lux",
                date: pr.created_at,
                email: "private@example.com",
              },
            },
          },
        ]);
      if (path.endsWith("/files")) {
        if (moved) pr.head.sha = "b".repeat(40);
        return Response.json([
          {
            filename: "app.ts",
            status: "modified",
            additions: 1,
            deletions: 1,
            patch: "@@ -1 +1 @@\n-old\n+new",
          },
        ]);
      }
      if (path.endsWith("/reviews") || path.endsWith("/pulls/7/comments")) {
        if (req.method === "GET") return Response.json(reviews);
        const saved = {
          ...body,
          user: { login: "human" },
          state:
            body.event === "APPROVE"
              ? "APPROVED"
              : body.event === "REQUEST_CHANGES"
                ? "CHANGES_REQUESTED"
                : body.event === "COMMENT"
                  ? "COMMENTED"
                  : undefined,
        };
        reviews.push(saved);
        return Response.json(saved);
      }
      if (path.endsWith("/check-runs"))
        return Response.json({
          total_count: 1,
          check_runs: [
            {
              name: "Build",
              status: pending ? "queued" : "completed",
              conclusion: pending ? null : "success",
            },
          ],
        });
      if (path.endsWith("/status"))
        return Response.json({ total_count: 0, state: "pending" });
      if (path === "/user") return Response.json({ login: "human" });
      if (path.endsWith("/comments")) {
        if (req.method === "POST")
          comments.push({ body: body.body, user: { login: "human" } });
        return Response.json(comments);
      }
      if (path.includes("/contents/recordings/"))
        return new Response("0123456789", {
          headers: { "content-type": "video/mp4" },
        });
      throw new Error("Unexpected path " + path);
    };
    const access = (scopes: string[], account = owner) => ({
      id: "review-fixture",
      owner: account,
      scopes,
    });
    const call = async (
      path: string,
      method = "GET",
      body?: any,
      scopes = ["read"],
      account = owner,
      headers: Record<string, string> = {},
    ) => {
      try {
        return await hostedAPI(
          new Request("https://lux.example.test/api/v1" + path, {
            method,
            headers: { "Content-Type": "application/json", ...headers },
            ...(body ? { body: JSON.stringify(body) } : {}),
          }),
          account,
          access(scopes, account),
        );
      } catch (e) {
        return failure(e);
      }
    };
    try {
      await store.query(
        "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,42,'owner',1,$2)",
        [owner, seal("private-review-token", `${owner}:42:github:access`)],
      );
      const settings = await (await call("/reviews")).json();
      assert.equal(settings.installations[0].installation_id, 42);
      const installationId = settings.installations[0].installation_id;
      const repositories = await call("/reviews/repositories", "POST", {
        installationId,
        page: 1,
      });
      assert.equal(repositories.status, 200);
      assert.equal(
        (await repositories.json()).repositories[0].full_name,
        "owner/repo",
      );
      const input = { installationId, repository: "owner/repo" };
      const ready = {
        ...input,
        number: 7,
        sha,
        action: "ready",
        requestId: randomUUID(),
      };
      assert.deepEqual(
        (await (await call("/reviews/search", "POST", input)).json()).bugs,
        [],
      );
      assert.equal(
        (await call("/reviews/search", "POST", { ...input, number: 7 })).status,
        404,
      );
      for (const action of ["ready", "merge", "deny", "changes"])
        assert.equal(
          (
            await call(
              "/reviews/decision",
              "POST",
              { ...ready, action, feedback: "Please retry." },
              ["review"],
            )
          ).status,
          404,
        );
      const source = randomUUID(),
        finding = randomUUID();
      const insert = async (kind: string, id: string, data: object) =>
        store.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
          [
            owner,
            kind,
            id,
            { id, createdAt: new Date().toISOString(), ...data },
          ],
        );
      await insert("run", source, { state: "completed" });
      const reviewProjectId = randomUUID();
      await insert("project", reviewProjectId, { name: "Checkout" });
      await insert("finding", finding, {
        runId: source,
        status: "confirmed",
        projectId: reviewProjectId,
        severity: "high",
      });
      for (const number of [3, 5, 6, 7]) {
        const run = randomUUID();
        await insert("run", run, {
          state: "completed",
          repair: {
            findingId: finding,
            repository: number === 5 ? "owner/other" : input.repository,
            revision: 1,
          },
          repairResult: { number, commit: sha },
        });
        await store.recordPublication(
          await store.get("run", run),
          number === 6 ? 601 : number * 100,
        );
      }
      const list = await call("/reviews/search", "POST", input);
      assert.equal(list.status, 200);
      const feed = await list.json();
      assert.equal(feed.bugs.length, 2);
      assert.equal(feed.bugs[0].publication.project, "Checkout");
      assert.equal(feed.bugs[0].publication.severity, "high");
      assert.deepEqual(
        feed.bugs.map((pr: { id: string }) => pr.id),
        ["3", "7"],
      );
      assert(!calls.some((call) => call.method !== "GET"));
      assert(feed.bugs[0].evidence.before.startsWith("/api/v1/reviews/media?"));
      assert(!JSON.stringify(feed).includes("private-review-token"));
      assert.equal(
        (
          await call(
            "/reviews/search",
            "POST",
            input,
            ["read"],
            "review-other:" + randomUUID(),
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await call("/reviews/search", "POST", {
            ...input,
            repository: "owner/other",
          })
        ).status,
        403,
      );
      const direct = await call("/reviews/search", "POST", {
        ...input,
        number: 7,
      });
      assert.equal(direct.status, 200);
      const selected = (await direct.json()).bugs.find(
        (item: { id: string }) => item.id === "7",
      );
      assert.equal(selected.publication.findingId, finding);
      assert.equal(selected.checked, true);
      assert.equal(selected.description, "Keep the selection.");
      assert.deepEqual(selected.reviewers, ["sam", "@shop"]);
      assert.deepEqual(selected.checks, {
        total: 1,
        items: [{ name: "Build", state: "success" }],
      });
      assert.equal(selected.mergeBlocker, undefined);
      const codeRequest = { ...input, number: 7, changes: { sha, page: 1 } };
      const decide = (action: string, extra = {}) =>
        call(
          "/reviews/decision",
          "POST",
          { ...ready, requestId: randomUUID(), action, ...extra },
          ["review"],
        );
      pr.body = "";
      const withoutEvidence = (
        await (await call("/reviews/search", "POST", codeRequest)).json()
      ).bugs.find((item: { id: string }) => item.id === "7");
      assert.equal(withoutEvidence.evidence, null);
      assert.deepEqual(withoutEvidence.changes.commits, [
        { sha, author: "lux", title: "Keep blue selected", at: pr.created_at },
      ]);
      assert.equal(withoutEvidence.changes.files[0].filename, "app.ts");
      assert.equal(withoutEvidence.mergeReady, false);
      assert.equal((await decide("merge")).status, 409);
      pr.body = manifest;
      moved = true;
      assert.equal(
        (await call("/reviews/search", "POST", codeRequest)).status,
        409,
      );
      moved = false;
      pr.head.sha = sha;
      pending = true;
      assert.equal((await decide("merge")).status, 409);
      assert.equal(
        (await decide("approve", { targetBranch: "other" })).status,
        409,
      );
      const comment = {
        feedback: "@sam check this",
        location: { path: "app.ts", line: 1, side: "RIGHT" },
        requestId: randomUUID(),
      };
      assert.equal((await decide("comment", comment)).status, 200);
      assert.equal((await decide("comment", comment)).status, 200);
      assert.equal(reviews.length, 1);
      const revision = {
        feedback: "Please cover a retry.",
        requestId: randomUUID(),
      };
      assert.equal((await decide("request_changes", revision)).status, 200);
      assert.equal((await decide("request_changes", revision)).status, 200);
      assert.equal((await decide("comment", revision)).status, 409);
      assert.equal(reviews.length, 2);
      assert.equal(
        (await decide("comment", { feedback: "@sam check the discussion" }))
          .status,
        200,
      );
      const full = "я".repeat(2000);
      assert.equal((await decide("comment", { feedback: full })).status, 200);
      assert(calls.some((call) => call.body?.body?.startsWith(full)));
      assert.equal(
        (await decide("comment", { feedback: full + "я" })).status,
        400,
      );
      assert.equal((await decide("approve")).status, 200);
      assert.equal(
        (await decide("changes", { feedback: "Fix it" })).status,
        200,
      );
      assert.equal(comments.length, 1);
      comments.length = 0;
      assert.equal(
        calls.find((c) => c.path.endsWith("/reviews") && c.method === "POST")
          .body.commit_id,
        sha,
      );
      pending = false;
      pr.mergeable_state = "blocked";
      assert.equal((await decide("merge")).status, 409);
      pr.mergeable_state = "clean";
      pr.user.login = "human";
      assert.equal((await decide("approve")).status, 409);
      pr.user.login = "lux";
      pr.head.sha = "b".repeat(40);
      for (const action of [
        "approve",
        "comment",
        "changes",
        "request_changes",
        "deny",
      ]) {
        assert.equal(
          (await decide(action, { sha: pr.head.sha, feedback: "Stale" }))
            .status,
          409,
        );
      }
      const changed = await call("/reviews/search", "POST", {
        ...input,
        number: 7,
      });
      assert.equal(changed.status, 200);
      const stale = await changed.json();
      assert.deepEqual(stale.bugs, []);
      assert.deepEqual(stale.stale, {
        id: "7",
        draft: false,
        findingId: finding,
        message: "The commit changed since Lux published this fix.",
      });
      assert.equal(
        (await call("/reviews/search", "POST", { ...input, number: 6 })).status,
        404,
      );
      assert.equal(
        (
          await call(
            "/reviews/decision",
            "POST",
            { ...ready, sha: pr.head.sha, action: "merge" },
            ["review"],
          )
        ).status,
        409,
      );
      assert(!calls.some((c) => c.path.endsWith("/merge")));
      pr.body = manifest.replaceAll(sha, pr.head.sha);
      const changedList = await call("/reviews/search", "POST", input);
      assert.equal(
        (await changedList.json()).bugs.some(
          (bug: { id: string }) => bug.id === "7",
        ),
        false,
      );
      pr.body = manifest;
      pr.head.sha = sha;
      assert.equal(feed.bugs[0].publication.findingId, finding);
      assert.equal(
        (await call("/reviews/decision", "POST", ready, ["review"])).status,
        409,
      );
      pr.draft = true;
      assert.equal(
        (await call("/reviews/decision", "POST", ready)).status,
        403,
      );
      assert.equal(
        (
          await call(
            "/reviews/decision",
            "POST",
            { ...ready, sha: "b".repeat(40) },
            ["review"],
          )
        ).status,
        409,
      );
      assert(!calls.some((c) => c.path === "/graphql"));
      assert.equal(
        (await call("/reviews/decision", "POST", ready, ["review"])).status,
        200,
      );
      assert.equal(calls.filter((c) => c.path === "/graphql").length, 1);
      pr.draft = false;
      let starts = 0;
      for (const [outcome, expected] of [
        ["still_failing", "still_broken"],
        ["inconclusive", "check_failed"],
        ["fixed", "passed"],
      ] as const) {
        const number = starts + 11,
          run = randomUUID(),
          issue = randomUUID(),
          check = randomUUID();
        await insert("finding", issue, { runId: source, status: "confirmed" });
        await insert("run", run, {
          state: "completed",
          repair: {
            findingId: issue,
            repository: input.repository,
            revision: 1,
          },
          repairResult: { number, commit: sha },
        });
        await store.recordPublication(
          await store.get("run", run),
          number * 100,
        );
        const pull = { ...pr, id: number * 100, number, merged: true };
        const webhook = {
          action: "closed",
          installation: { id: 42 },
          repository: { full_name: input.repository, default_branch: "main" },
          pull_request: pull,
        };
        const start = async (tx: PostgresStore) => {
          starts++;
          await tx.query(
            "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
            [
              owner,
              check,
              {
                id: check,
                createdAt: new Date().toISOString(),
                state: "queued",
                fixCheck: { findingId: issue },
              },
            ],
          );
        };
        await checkMergedPull(
          store,
          { ...webhook, pull_request: { ...pull, merged: false } },
          start,
        );
        await checkMergedPull(
          store,
          { ...webhook, installation: { id: 43 } },
          start,
        );
        await verifyMergedPull(
          store,
          input.repository,
          { ...pull, head: { sha: "f".repeat(40) } },
          start,
        );
        assert.equal(starts, number - 11);
        if (outcome === "fixed")
          await verifyMergedPull(store, input.repository, pull, start);
        await checkMergedPull(store, webhook, start);
        await checkMergedPull(store, webhook, start);
        await verifyMergedPull(store, input.repository, pull, start);
        assert.equal(starts, number - 10);
        const pending = await store.get("finding", issue);
        assert.equal(pending.fixRequest?.mergedRevision, sha);
        assert.equal(
          (await findingFixStatus(store, pending))?.state,
          "checking",
        );
        assert.equal(await settleFixRequest(store, issue), undefined);
        await store.query(
          "UPDATE lux_records SET data=data || $3::jsonb WHERE owner=$1 AND id=$2",
          [
            owner,
            check,
            { state: "completed", fixResult: { status: outcome } },
          ],
        );
        assert.equal((await settleFixRequest(store, issue))?.state, expected);
        const settled = await store.get("finding", issue);
        assert.equal((await findingFixStatus(store, settled))?.state, expected);
        assert.equal(settled.queueState === "fixed", expected === "passed");
        await checkMergedPull(store, webhook, start);
        assert.equal(starts, number - 10);
      }
      const projectId = randomUUID(),
        agentId = randomUUID();
      await insert("project", projectId, { origin: "https://shop.example" });
      await insert("agent", agentId, { projectId });
      await store.query(
        `INSERT INTO lux_deployment_rules(id,owner,installation_id,repository_id,repository_name,agent_id)
         VALUES(gen_random_uuid(),$1,42,1,$2,$3)`,
        [owner, input.repository, agentId],
      );
      const mergedCommit = "d".repeat(40);
      const publish = async (number: number, project = projectId) => {
        const issue = randomUUID(),
          run = randomUUID();
        await insert("finding", issue, {
          projectId: project,
          runId: source,
          status: "confirmed",
        });
        await insert("run", run, {
          state: "completed",
          repair: {
            findingId: issue,
            repository: input.repository,
            revision: 1,
          },
          repairResult: { number, commit: sha },
        });
        await store.recordPublication(
          await store.get("run", run),
          number * 100,
        );
        return {
          issue,
          run,
          pull: {
            ...pr,
            id: number * 100,
            number,
            merged: true,
            merge_commit_sha: mergedCommit,
          },
        };
      };
      const checked: string[] = [];
      const start = async (_tx: PostgresStore, issue: { id: string }) => {
        checked.push(issue.id);
        await insert("run", randomUUID(), {
          state: "queued",
          fixCheck: { findingId: issue.id },
        });
      };
      const watched = await publish(21);
      await checkMergedPull(
        store,
        {
          action: "closed",
          installation: { id: 42 },
          repository: { full_name: input.repository, default_branch: "main" },
          pull_request: watched.pull,
        },
        start,
      );
      assert.deepEqual(
        checked,
        [],
        "A merge must not check the old running app",
      );
      const waiting = await store.get("finding", watched.issue);
      assert.equal(waiting.fixRequest?.autoCheckedAt, undefined);
      assert.equal(
        (await findingFixStatus(store, waiting))?.state,
        "waiting_for_deploy",
      );
      assert.equal(
        (await store.get("run", watched.run)).mergeVerification,
        "waiting_for_deploy",
      );
      await verifyMergedPull(store, input.repository, watched.pull, start);
      assert.deepEqual(checked, []);
      const created_at = new Date(Date.now() + 1000).toISOString();
      const deployed = (sha: string, time = created_at) =>
        productionRevision(input.repository, "private-review-token", 32, {
          sha,
          created_at: time,
        });
      const deployment = deployed(mergedCommit);
      const deploy = (id: string, details = deployment, project = projectId) =>
        checkFixesAfterDeploy(store, project, id, start, details);
      assert.deepEqual(
        await deploy("other-project", deployment, randomUUID()),
        [],
      );
      assert.deepEqual(
        await deploy("unrelated", {
          ...deployment,
          repository: "owner/elsewhere",
        }),
        [],
      );
      assert.deepEqual(
        await deploy("stale", deployed(mergedCommit, "2021-01-01T00:00:00Z")),
        [],
      );
      assert.deepEqual(await deploy("rollback", deployed("b".repeat(40))), []);
      assert.deepEqual(checked, []);
      assert.equal(
        await deployed("c".repeat(40)).includes(
          mergedCommit,
          waiting.fixRequest!.requestedAt,
        ),
        true,
      );
      await Promise.all([deploy("production"), deploy("production")]);
      assert.deepEqual(checked, [watched.issue]);
      assert.equal(
        (await store.get("finding", watched.issue)).fixRequest?.deploymentId,
        "production",
      );
      assert.deepEqual(await deploy("later"), []);
      const manual = await publish(22);
      await verifyMergedPull(store, input.repository, manual.pull, start);
      assert.equal(
        (
          await call(
            "/findings/" + manual.issue + "/fix-request/check",
            "POST",
            {},
            ["read"],
          )
        ).status,
        403,
      );
      assert.deepEqual(checked, [watched.issue]);
      const now = await withWorkspaceRequest(
        new Request(
          "https://lux.example.test/api/v1/findings/" +
            manual.issue +
            "/fix-request/check",
          { method: "POST" },
        ),
        owner,
        access(["run"]),
        () => markFindingFixed(store, manual.issue, owner, true, start),
      );
      assert.equal(now.fixStatus?.state, "checking");
      await deploy("after-manual");
      assert.deepEqual(checked, [watched.issue, manual.issue]);
      const immediate = await publish(23, randomUUID());
      await verifyMergedPull(store, input.repository, immediate.pull, start);
      assert.deepEqual(checked, [watched.issue, manual.issue, immediate.issue]);
      await store.update("project", projectId, {
        origin: "https://github.com/owner/repo",
      });
      const code = await publish(24);
      await verifyMergedPull(store, input.repository, code.pull, start);
      assert.deepEqual(checked, [
        watched.issue,
        manual.issue,
        immediate.issue,
        code.issue,
      ]);
      await store.update("project", projectId, {
        origin: "https://shop.example",
      });
      await store.update("finding", finding, { projectId });
      const decision = {
        ...input,
        number: 7,
        sha,
        action: "changes",
        feedback: "Keep blue after paste",
        requestId: randomUUID(),
      };
      assert.equal(
        (await call("/reviews/decision", "POST", decision)).status,
        403,
      );
      assert.equal(
        (await call("/reviews/decision", "POST", decision, ["review"])).status,
        200,
      );
      assert.equal(
        (await call("/reviews/decision", "POST", decision, ["review"])).status,
        200,
      );
      assert.equal(comments.length, 1);
      assert.equal(
        (
          await call(
            "/reviews/decision",
            "POST",
            { ...decision, feedback: "Different feedback" },
            ["review"],
          )
        ).status,
        409,
      );
      const tool = await callCustomerTool(
        "lux_post_reviews_search",
        { body: input, idempotencyKey: randomUUID() },
        access(["read"]),
      );
      assert(!tool.isError);
      const toolText = tool.content.find((item) => item.type === "text");
      assert(toolText?.type === "text");
      const toolFeed = JSON.parse(toolText.text);
      assert.equal(toolFeed.status, 200);
      assert.deepEqual(
        toolFeed.result.bugs.map((pr: { id: string }) => pr.id),
        ["3", "7"],
      );
      assert.equal(
        (
          await call(
            "/reviews/decision",
            "POST",
            { ...decision, action: "merge" },
            ["review"],
          )
        ).status,
        200,
      );
      assert.equal(calls.find((c) => c.path.endsWith("/merge")).body.sha, sha);
      assert.equal(
        (await store.get("finding", finding)).fixRequest?.checkUnavailable,
        true,
      );
      await deploy("after-denied");
      assert.deepEqual(checked, [
        watched.issue,
        manual.issue,
        immediate.issue,
        code.issue,
      ]);
      // Both a fresh squash and a retry after GitHub merged the pull must
      // retain the original publication, repository and production revision.
      for (const number of [25, 26]) {
        const { issue, run, pull } = await publish(number);
        const alreadyMerged = number === 26;
        const path = "/repos/owner/repo/pulls/" + number;
        const priorTime = "2026-01-02T03:04:05Z";
        mergePulls.set(path, {
          ...pull,
          merged: alreadyMerged,
          state: alreadyMerged ? "closed" : "open",
          merged_at: alreadyMerged ? priorTime : undefined,
          merge_commit_sha: alreadyMerged ? mergedCommit : undefined,
        });
        const before = Date.now();
        const response = await call(
          "/reviews/decision",
          "POST",
          {
            ...ready,
            number,
            action: "merge",
            requestId: randomUUID(),
            targetBranch: "main",
          },
          ["review", "run"],
        );
        assert.equal(response.status, 200);
        assert.equal(
          (await response.json()).verification,
          "waiting_for_deploy",
        );
        const request = (await store.get("finding", issue)).fixRequest!;
        assert.equal(request.mergedRevision, sha);
        assert.equal(request.mergedRepositoryId, 1);
        assert.equal(request.mergedRepository, input.repository);
        assert.equal(
          request.mergeCommit,
          alreadyMerged ? mergedCommit : "e".repeat(40),
        );
        if (alreadyMerged) assert.equal(request.mergedAt, priorTime);
        else
          assert(
            Date.parse(request.mergedAt!) >= before &&
              Date.parse(request.mergedAt!) <= Date.now(),
          );
        assert.equal(request.autoCheckedAt, undefined);
        assert.equal(
          (await store.get("run", run)).mergeVerification,
          "waiting_for_deploy",
        );
        assert.equal(
          calls.filter((c) => c.path === path + "/merge").length,
          alreadyMerged ? 0 : 1,
        );
      }
      const mediaPath = feed.bugs[0].evidence.before.replace("/api/v1", "");
      const media = await call(mediaPath, "GET", undefined, ["read"], owner, {
        range: "bytes=2-5",
      });
      assert.equal(media.status, 206);
      assert.equal(await media.text(), "2345");
      assert.equal(media.headers.get("cache-control"), "private, no-store");
      assert.equal(
        (
          await call(
            mediaPath,
            "GET",
            undefined,
            ["read"],
            "review-other:" + randomUUID(),
          )
        ).status,
        403,
      );
      const invalid = new URL("https://lux.example.test" + mediaPath);
      invalid.searchParams.set("src", "https://evil.example/secret");
      assert.equal((await call(invalid.pathname + invalid.search)).status, 400);
      assert.equal(
        (
          await call(mediaPath, "GET", undefined, ["read"], owner, {
            range: "bytes=30-40",
          })
        ).status,
        416,
      );
      await mkdir("artifacts/reviews", { recursive: true });
      await writeFile(
        "artifacts/reviews/api-report.json",
        JSON.stringify(
          {
            accountIsolation: true,
            repositoryIsolation: true,
            reviewScope: true,
            feedbackDeduplication: true,
            exactCommitMerge: true,
            mcpSearch: true,
            comparisonAdmission: true,
            privateMedia: true,
            rangeRequest: true,
            modelCalls: 0,
            externalGithubCalls: 0,
          },
          null,
          2,
        ),
      );
    } finally {
      globalThis.fetch = original;
      await store.query("DELETE FROM lux_github_installations WHERE owner=$1", [
        owner,
      ]);
      await store.query("DELETE FROM lux_records WHERE owner=$1", [owner]);
      await pool.end();
    }
  },
);
