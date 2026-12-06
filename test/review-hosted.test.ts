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
      html_url: "https://github.com/owner/repo/pull/7",
      created_at: "2026-10-27T00:00:00Z",
      state: "open",
      draft: false,
      title: "Keep blue selected",
      head: { sha },
      base: { ref: "main", repo: { full_name: "owner/repo" } },
      body: manifest,
      user: { login: "lux" },
    };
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
          default_branch: "main",
          permissions: { push: true },
          allow_squash_merge: true,
        });
      if (path === "/repos/owner/repo/pulls")
        return Response.json([
          pr,
          { ...pr, number: 3, created_at: "2026-10-26T00:00:00Z" },
          { ...pr, number: 8, body: "Code review only" },
          { ...pr, number: 9, body: "```patch-review\ninvalid\n```" },
          { ...pr, number: 10, head: { sha: "b".repeat(40) } },
        ]);
      if (path === "/repos/owner/repo/pulls/7/merge")
        return Response.json({ merged: true });
      if (path === "/repos/owner/repo/pulls/7") return Response.json(pr);
      if (path.endsWith("/check-runs"))
        return Response.json({
          total_count: 1,
          check_runs: [{ status: "completed", conclusion: "success" }],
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
      const list = await call("/reviews/search", "POST", input);
      assert.equal(list.status, 200);
      const feed = await list.json();
      assert.equal(feed.bugs.length, 2);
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
      await pool.end();
    }
  },
);
