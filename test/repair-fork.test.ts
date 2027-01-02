// Exercise admission, the native importer, browser sessions, publication,
// recovery and the public outcome queue with offline transports.
import "./offline-openai.ts";
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID, randomBytes } from "node:crypto";
import { migrate } from "../scripts/migrate.ts";
import { performanceDatabase } from "./performance-database.ts";
import { localStorage } from "./enterprise-storage.ts";
import { clerkDirectory } from "../src/clerk-identity.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { sessionRequest } from "../src/customer-requests.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { AgentsAPI } from "../src/provider.ts";
import { seal } from "../src/secrets.ts";
import { receiveGithubWebhook } from "../src/github-deployments.ts";
import { refreshOutcomes } from "../src/outcome-refresh.ts";
import { reviewEvidence } from "../src/reviews.ts";
import { reviewPublications } from "../src/review-publications.ts";
import { hostedAPI, csrf, failure } from "../src/hosted-api.ts";
import { retainNativeArtifacts } from "../src/native-artifacts.ts";
import { stageRepair } from "../src/repair-approval.ts";
import { bumpFindingRevision } from "../src/finding-history.ts";
import { deleteExpiredEvidence } from "../src/evidence-retention.ts";

const people = ["clerk:user_first", "clerk:user_second"];
const outsider = "clerk:user_third";
// Only an in-process Request uses this origin. The transport rejects external traffic.
const origin = "https://luxagent.dev";
const publisher = "lux-qa";
const token = "offline-publisher";
const base = "a".repeat(40),
  sha = "b".repeat(40),
  revisedSha = "c".repeat(40);
// Refusals must come from the intended check, not another 403 or 409.
const unavailable = "This fix cannot be published from this account.";
const changed = "This fix changed or expired. Review it again.";
const moving = "The repository or branch changed. Review the fix again.";
const repo = {
  id: 11,
  full_name: "acme/shop",
  default_branch: "main",
  private: false,
  visibility: "public",
  archived: false,
  disabled: false,
};
const user = { id: 99, login: publisher, type: "User" };
const fork = {
  id: 22,
  full_name: "lux-qa/shop",
  private: false,
  parent: repo,
  owner: user,
  permissions: { push: true },
  fork: true,
};

test("only the two signed-in people can approve the exact public fix once", async (t) => {
  const db = await performanceDatabase();
  const storage = await localStorage();
  Object.assign(process.env, {
    DATABASE_URL: db.url,
    LUX_RUNTIME: "hosted",
    VERCEL: "1",
    VERCEL_ENV: "production",
    VERCEL_TARGET_ENV: "production",
    LUX_TEST_TRANSPORT: "1",
    APP_ORIGIN: origin,
    LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    LUX_CSRF_SECRET: "offline",
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "fixture",
    CLERK_SECRET_KEY: "fixture",
    CLERK_WEBHOOK_SIGNING_SECRET: "fixture",
    CRON_SECRET: "fixture",
    LUX_QA_APPROVERS: people.join(","),
    LUX_QA_GITHUB_ID: "99",
    LUX_QA_GITHUB_TOKEN: token,
    LUX_QA_PUBLISHING: "1",
  });
  delete process.env.LUX_OUTCOME_GITHUB_CONNECTION;
  t.after(async () => {
    storage.close();
    await database().end();
    await db.close();
  });
  t.mock.method(
    clerkDirectory,
    "requireActiveSession",
    async (actor: string, session: string) =>
      assert.equal(session, "active-" + actor),
  );
  t.mock.method(
    clerkDirectory as Required<typeof clerkDirectory>,
    "githubUserId",
    async () => "88",
  );
  const transport = globalThis.fetch;
  const scenarios = [
    "success",
    "lost response",
    "retention",
    "stale branch",
    "base advanced",
  ];
  for (const [index, scenario] of scenarios.entries()) {
    const actor = people[index ? 1 : 0]!;
    const owner = index ? "workspace:" + randomUUID() : actor;
    const store = new PostgresStore(owner);
    if (index) {
      await store.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Shop',$2)",
        [owner, people[0]],
      );
      for (const person of people)
        await store.query(
          "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES(gen_random_uuid(),$1,$2,'operator')",
          [owner, person],
        );
      // A company admin has every role, but is not one of the two approvers.
      await store.query(
        "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES(gen_random_uuid(),$1,$2,'admin')",
        [owner, outsider],
      );
    }
    await store.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [owner, seal("sk-test-fixture", owner + ":openai")],
    );
    const project = await store.insert(
      "project",
      projectSchema.parse({ origin: "https://github.com/acme/shop" }),
    );
    const agent = await store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        mode: "first",
        execution: "openai_hosted",
      }),
    );
    const source = await store.insert("run", {
      agentId: agent.id,
      snapshot: { project, agent },
      state: "completed",
      execution: "openai_hosted",
      phase: "verify",
      actions: 2,
      deadline: Date.now(),
      cleanPasses: 0,
      discoveryVersion: 0,
      verifierSessionIds: [],
      investigation: { repository: "acme/shop", branch: "main", commit: base },
    });
    const finding = await store.insert("finding", {
      runId: source.id,
      projectId: project.id,
      status: "confirmed",
      severity: "medium",
      title: "Keep the selected color",
      expected: "Green remains selected",
      actual: "Red replaces green",
      basis: "Latest choice",
      surface: "/",
      steps: "Pick green",
      evidenceIds: [],
      fingerprint: "a".repeat(64),
      assertion: { field: "body", operator: "contains", value: "green" },
    });
    await store.query(
      "INSERT INTO lux_benchmark_runs(owner,run_id,repository) VALUES($1,$2,'acme/shop')",
      [owner, source.id],
    );
    await store.query(
      "INSERT INTO lux_benchmark_results(run_id,finding_id,result) VALUES($1,$2,'confirmed')",
      [source.id, finding.id],
    );
    if (!index) {
      // Upgrade an existing benchmark without replaying its migration.
      await db.pool.query(
        "DROP TABLE lux_repair_approvals; DELETE FROM lux_migrations WHERE version=120",
      );
      assert.deepEqual((await migrate(db.pool)).applied, [120]);
      assert.deepEqual((await migrate(db.pool)).applied, []);
    }
    const call = async (
      body: unknown,
      who = actor,
      session = "active-" + who,
    ) => {
      const req = new Request(
        process.env.APP_ORIGIN +
          (body === undefined
            ? "/api/projects/" + project.id + "/repairs"
            : "/api/findings/" + finding.id + "/repair"),
        {
          method: body === undefined ? "GET" : "POST",
          headers: {
            origin: process.env.APP_ORIGIN!,
            "x-lux-csrf": csrf(owner),
            "x-lux-workspace": owner,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        },
      );
      const response = await sessionRequest(
        req,
        who,
        (r, s) => hostedAPI(r, who, undefined, s),
        session,
      ).catch(failure);
      const text = await response.text();
      assert(!text.includes(token));
      return { status: response.status, text };
    };
    const refused = async (
      request: unknown,
      status: number,
      message: string,
      who = actor,
      label = "",
    ) => {
      const result = await call(request, who);
      assert.equal(result.status, status, label + result.text);
      assert.equal(JSON.parse(result.text).error, message, label);
    };
    let githubRequests = 0;
    const branches = new Map<string, string>();
    let writes = 0,
      posts = 0,
      tip = sha,
      forkPosts = 0,
      // Cover a missing fork in a personal and a company workspace.
      exists = !!index && scenario !== "retention",
      forkState: "ready" | "unavailable" | "pending" = "ready",
      wrong = false,
      scope = "public_repo",
      moved = false,
      badFork = false;
    let pr: any;
    const api = t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const req = new Request(input, init);
        const url = new URL(req.url),
          path = url.pathname;
        if (url.hostname !== "api.github.com") {
          assert(!req.headers.get("authorization")?.includes(token));
          if (
            ["127.0.0.1", "api.openai.com", "api.clerk.com"].includes(
              url.hostname,
            )
          )
            return transport(input, init);
          throw Error("Unexpected transport");
        }
        ++githubRequests;
        if (path === "/user")
          return Response.json(wrong ? { ...user, id: 100 } : user, {
            headers: { "x-oauth-scopes": scope },
          });
        if (path === "/user/88")
          return Response.json({ id: 88, login: "contributor", type: "User" });
        if (path === "/repos/acme/shop") {
          assert(!req.headers.has("authorization"));
          return Response.json(repo);
        }
        if (path.endsWith("/git/ref/heads/main"))
          return Response.json({ object: { sha: moved ? sha : base } });
        assert.equal(req.headers.get("authorization"), "Bearer " + token);
        assert.equal(req.redirect, "error");
        if (req.method === "GET") {
          if (path === "/repos/lux-qa/shop")
            return exists
              ? Response.json(
                  badFork ? { ...fork, parent: { ...repo, id: 55 } } : fork,
                )
              : new Response(null, { status: 404 });
          if (path.endsWith("/git/commits/" + (moved ? sha : base)))
            return Response.json({ tree: { sha: base } });
          if (path.includes("/git/matching-refs/heads/"))
            return Response.json(
              [...branches]
                .filter(([ref]) =>
                  ref.startsWith("refs/heads/" + path.split("/heads/")[1]),
                )
                .map(([ref, sha]) => ({ ref, object: { sha } })),
            );
          if (path.includes("/git/ref/heads/"))
            return Response.json({
              object: {
                sha: branches.get("refs/heads/" + path.split("/heads/")[1]),
              },
            });
          if (path === "/repos/acme/shop/pulls")
            return Response.json(
              pr &&
                url.searchParams.get("head") === publisher + ":" + pr.head.ref
                ? [pr]
                : [],
            );
          throw Error(path);
        }
        ++writes;
        assert.equal(req.method, "POST");
        const body = await req.json();
        assert.doesNotMatch(
          JSON.stringify(body),
          /clerk:|offline-publisher|sensitive-log/,
        );
        if (path === "/repos/acme/shop/forks") {
          forkPosts++;
          if (forkState === "unavailable")
            return new Response(null, { status: 502 });
          // GitHub accepts a fork before the repository can be read.
          exists = forkState === "ready";
          return Response.json(fork, { status: 202 });
        }
        if (path === "/repos/acme/shop/pulls") {
          posts++;
          const ref = (await store.get("run", runId)).repair!.branch;
          assert.equal(body.head, "lux-qa:" + ref);
          assert.equal(body.base, "main");
          assert.equal(body.draft, true);
          assert.match(body.body, /patch-review/);
          assert(body.body.includes("acme/shop/" + tip + "/recordings/lux/"));
          const at = "2026-01-01T00:00:00Z";
          pr = {
            ...body,
            id: 321 + index,
            number: 40 + index,
            user,
            head: { repo: fork, sha: tip, ref },
            base: { repo, ref: "main", sha: moved ? sha : base },
            html_url: "https://github.com/acme/shop/pull/" + (40 + index),
            state: "open",
            updated_at: at,
            created_at: at,
            closed_at: null,
            merged_at: null,
            merge_commit_sha: null,
          };
          if (scenario === "retention") {
            await store.update("run", source.id, {
              completedAt: new Date(Date.now() - 32 * 86400000).toISOString(),
            });
            await deleteExpiredEvidence();
          }
          if (scenario === "lost response") {
            pr.user = { ...user, id: 100 };
            throw Error("lost response");
          }
          return Response.json(pr);
        }
        assert(path.startsWith("/repos/lux-qa/shop/git/"));
        if (path.endsWith("/commits")) {
          assert.deepEqual(body.parents, [moved ? sha : base]);
          assert.equal(body.author.name, "contributor");
          assert.match(body.message, /Co-authored-by: Lux/);
        }
        if (path.endsWith("/refs")) {
          assert(!branches.has(body.ref));
          assert.equal(body.sha, tip);
          branches.set(body.ref, body.sha);
          if (scenario === "stale branch") moved = true;
        }
        return Response.json({ sha: tip });
      },
    );
    const prepare = { publisher, action: "prepare" };
    // Try each setting alone, with every other production setting valid.
    const denied = async (
      settings: readonly (readonly [string, string | undefined])[],
      requests: unknown[],
    ) => {
      const before = githubRequests;
      for (const [key, value] of settings) {
        const saved = process.env[key];
        try {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
          for (const request of requests)
            await refused(
              request,
              403,
              unavailable,
              actor,
              key + "=" + value + " ",
            );
          assert.equal(githubRequests, before);
        } finally {
          if (saved === undefined) delete process.env[key];
          else process.env[key] = saved;
        }
      }
    };
    const checkDenied = async (...requests: unknown[]) => {
      await denied(
        [
          // Only the exact opt-in enables publishing.
          ...[undefined, "", "0", "true", " 1", "1 "].map(
            (value) => ["LUX_QA_PUBLISHING", value] as const,
          ),
          // Exactly two distinct Clerk subjects, including this person.
          ...[
            undefined,
            "",
            actor,
            actor + "," + actor,
            [...people, outsider].join(","),
            people.join(", "),
            actor + ",user_second",
            actor + ",second@example.test",
            actor + ",workspace:" + randomUUID(),
            "clerk:user_third,clerk:user_fourth",
          ].map((value) => ["LUX_QA_APPROVERS", value] as const),
          ...[undefined, "", "0", "lux-qa"].map(
            (value) => ["LUX_QA_GITHUB_ID", value] as const,
          ),
          ["LUX_QA_GITHUB_TOKEN", undefined],
          ["LUX_QA_GITHUB_TOKEN", " "],
          // A complete copy of the settings cannot enable another environment.
          ...[
            undefined,
            "",
            " ",
            "dev",
            "development",
            "staging",
            "preview",
          ].map((value) => ["VERCEL_ENV", value] as const),
          ["VERCEL", undefined],
          ["VERCEL_TARGET_ENV", "staging"],
          ["VERCEL_TARGET_ENV", ""],
          ["APP_ORIGIN", "https://staging.example.test"],
          ["LUX_RUN_ID", "synthetic-worker"],
          ["LUX_RUNTIME", "local"],
          ["LUX_IDENTITY", "local"],
        ],
        requests,
      );
      if (index) {
        const before = githubRequests;
        for (const request of requests)
          await refused(request, 403, unavailable, outsider);
        assert.equal(githubRequests, before);
      }
    };
    await checkDenied(prepare);
    assert.equal(githubRequests, 0);
    assert.equal((await call(prepare, actor, "")).status, 403);
    assert.equal(
      (await call(prepare, "clerk:user_other")).status,
      index ? 403 : 404,
    );
    repo.private = true;
    assert((await call(prepare)).status >= 400);
    repo.private = false;
    const started = await call(prepare);
    assert.equal(started.status, 201, started.text);
    let runId = JSON.parse(started.text).id;
    const run = await store.update("run", runId, {
      sessionId: "fixture",
      state: "running",
    });
    const media = (phase: string, id = run.id) => ({
      path: "recordings/lux/" + id + "/" + phase + ".png",
      content: Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        Buffer.alloc(120),
      ]).toString("base64"),
    });
    const payload = {
      summary: "Keep the selected color",
      description: "Green stays selected.",
      kind: "image",
      files: ["src/app.ts", "scripts/lux-regression.mts"].map((path) => ({
        path,
        content: Buffer.from("export const color='green'").toString("base64"),
      })),
      media: { before: media("before"), after: media("after") },
      checks: [
        { name: "before", code: 1, output: "AssertionError: sensitive-log" },
        ...["after", "test"].map((name) => ({
          name,
          code: 0,
          output: "passed",
        })),
      ],
    };
    const provider = new AgentsAPI("sk-test-fixture");
    t.mock.method(provider, "listArtifacts", async () => ({
      data: [
        {
          id: "fixture",
          session_id: "fixture",
          turn_id: "turn",
          path: "/workspace/outputs/repair.json",
          size_bytes: JSON.stringify(payload).length,
        },
      ],
    }));
    t.mock.method(provider, "artifactFile", async () =>
      Buffer.from(JSON.stringify(payload)),
    );
    await retainNativeArtifacts(store, run, provider, "turn", []);
    const review = { publisher, action: "review", runId };
    assert.equal((await call(review)).status, 409);
    await store.update("run", runId, {
      state: "completed",
      completedAt: new Date().toISOString(),
    });
    const preview = await call(review);
    assert.equal(preview.status, 200, preview.text);
    const { approval, files } = JSON.parse(preview.text);
    assert.equal(files[0].content, payload.files[0]!.content);
    let publish = { ...review, action: "publish", approval };
    if (scenario === "success") {
      await store.update("project", project.id, {
        origin: "https://github.com/acme/other",
      });
      assert.equal((await call(publish)).status, 409);
      await store.update("project", project.id, {
        origin: project.origin,
        privateRepository: {},
      });
      assert.equal((await call(publish)).status, 409);
      await store.update("project", project.id, {
        privateRepository: project.privateRepository,
      });
      await bumpFindingRevision(store, project.id);
      assert.notEqual(
        (await store.get("project", project.id)).updatedAt,
        run.snapshot.project.updatedAt,
      );
      const after = await call(review);
      assert.equal(after.status, 200, after.text);
      assert.equal(JSON.parse(after.text).approval, approval);
    }
    await checkDenied(review, publish);
    if (index) {
      await store.query(
        "INSERT INTO lux_workspace_policies(owner,policy) VALUES($1,$2)",
        [owner, { exportRoles: ["admin"] }],
      );
      assert.equal((await call(publish)).status, 403);
      await store.query("DELETE FROM lux_workspace_policies WHERE owner=$1", [
        owner,
      ]);
    }
    await store.query(
      "UPDATE lux_repair_approvals SET expires_at=now() WHERE owner=$1",
      [owner],
    );
    assert.equal((await call(publish)).status, 409);
    await store.query(
      "UPDATE lux_repair_approvals SET expires_at=now()+interval '1 hour' WHERE owner=$1",
      [owner],
    );
    await store.update("run", runId, {
      repair: { ...run.repair!, branch: "lux/fix-" + randomUUID() },
    });
    assert.equal((await call(publish)).status, 409);
    await store.update("run", runId, { repair: run.repair });
    assert.equal(
      (await call({ ...publish, approval: "0".repeat(64) })).status,
      409,
    );
    assert(
      (await call({ ...publish, repository: "other/shop" })).status >= 400,
    );
    if (index) assert.equal((await call(publish, people[0])).status, 409);
    wrong = true;
    assert.equal((await call(publish)).status, 403);
    wrong = false;
    scope = "repo";
    assert.equal((await call(publish)).status, 403);
    scope = "public_repo";
    // Finish a fresh version. The old approval must not carry over, and
    // nothing else may block it: the new approval works on the same state.
    const approveRetry = async (id: string) => {
      const next = await store.get("run", id);
      assert.equal(next.repair!.branch, "lux/fix-" + finding.id + "-r2");
      assert.equal(next.repair!.baseSha, sha);
      const active = await store.update("run", id, {
        state: "running",
        sessionId: "fixture",
      });
      await stageRepair(store, active, {
        ...payload,
        files: payload.files.map((file) => ({
          ...file,
          content: Buffer.from("export const color='blue'").toString("base64"),
        })),
        media: { before: media("before", id), after: media("after", id) },
      });
      await store.update("run", id, {
        state: "completed",
        completedAt: new Date().toISOString(),
      });
      const before = writes;
      const revised = await call({ ...review, runId: id });
      assert.equal(revised.status, 200, revised.text);
      const fresh = JSON.parse(revised.text).approval;
      assert.notEqual(fresh, approval);
      await refused(publish, 409, changed);
      await refused({ ...publish, runId: id }, 409, changed);
      const untouched = await store.query(
        "SELECT approver,request_hash,decided_at,lease FROM lux_repair_approvals WHERE owner=$1 AND run_id=$2",
        [owner, id],
      );
      assert.deepEqual(untouched.rows, [
        { approver: null, request_hash: null, decided_at: null, lease: null },
      ]);
      assert.equal(writes, before);
      assert.equal(posts, 0);
      tip = revisedSha;
      runId = id;
      publish = { ...publish, runId: id, approval: fresh };
    };
    if (scenario === "base advanced") {
      const waiting = async () => {
        const status = await call(undefined);
        assert.equal(status.status, 200, status.text);
        return !!JSON.parse(status.text).attempts[0].awaitingApproval;
      };
      assert.equal(await waiting(), true);
      moved = true;
      await refused(publish, 409, moving);
      assert.equal(await waiting(), false);
      await refused(review, 409, changed);
      await refused(publish, 409, changed);
      const retry = await call({ ...prepare, retry: true });
      assert.equal(retry.status, 201, retry.text);
      assert.equal(writes, 0);
      await approveRetry(JSON.parse(retry.text).id);
    }
    if (index && exists) {
      badFork = true;
      assert.equal((await call(publish)).status, 409);
      badFork = false;
    }
    assert.equal(writes, 0);
    if (scenario === "stale branch") {
      await refused(publish, 409, moving);
      const old = "refs/heads/lux/fix-" + finding.id;
      assert.deepEqual([...branches], [[old, sha]]);
      assert.equal(posts, 0);
      // An ambiguous remote write cannot be retired during the settling window.
      await refused(
        { ...prepare, retry: true },
        409,
        "Publication is in progress. Check the fix again shortly.",
      );
      assert.equal((await store.get("run", runId)).repairPublishing, true);
      await store.query(
        "UPDATE lux_repair_approvals SET expires_at=now(),lease_until=now()-interval '1 hour' WHERE run_id=$1",
        [runId],
      );
      await refused(review, 409, changed);
      await refused(publish, 409, changed);
      await refused({ ...prepare, retry: true }, 409, changed, people[0]);
      const before = writes;
      const retry = await call({ ...prepare, retry: true });
      assert.equal(retry.status, 201, retry.text);
      assert.equal(writes, before);
      assert.equal((await store.get("run", runId)).repairPublishing, false);
      await approveRetry(JSON.parse(retry.text).id);
      assert.deepEqual([...branches], [[old, sha]]);
    }
    if (!exists) {
      // Each failed fork keeps the exact approval retryable by this person.
      for (const [state, status, message] of [
        [
          "unavailable",
          502,
          "Lux is temporarily unavailable. Please try again later.",
        ],
        ["pending", 409, "GitHub hasn't confirmed the fork. Retry this fix."],
      ] as const) {
        forkState = state;
        const before: number = writes;
        await refused(publish, status, message);
        assert.equal(writes, before + 1);
        assert.equal(posts, 0);
        assert.equal(branches.size, 0);
        const { rows } = await store.query(
          "SELECT approver,request_hash,lease,used_at FROM lux_repair_approvals WHERE owner=$1 AND run_id=$2",
          [owner, runId],
        );
        assert.deepEqual(rows, [
          {
            approver: actor,
            request_hash: approval,
            lease: null,
            used_at: null,
          },
        ]);
        assert.equal(
          (await store.get("run", runId)).repairPublishing,
          undefined,
        );
        const retry = await call(review);
        assert.equal(retry.status, 200, retry.text);
        assert.equal(JSON.parse(retry.text).approval, approval);
        if (index) await refused(publish, 409, changed, people[0]);
      }
      // The fork becomes readable, so the retry must not request another.
      exists = true;
      forkState = "ready";
    }
    const competing = await Promise.all([call(publish), call(publish)]);
    assert(
      competing.some(
        (result) => result.status === 409 || result.status === 200,
      ),
      JSON.stringify(competing),
    );
    if (scenario === "retention") {
      assert(
        competing.some((r) => r.status === 200),
        JSON.stringify(competing),
      );
      await store.update("run", source.id, {
        completedAt: new Date().toISOString(),
      });
    }
    if (scenario === "lost response") {
      assert.equal((await call(publish)).status, 409);
      assert.equal((await store.get("run", runId)).repairResult, undefined);
      pr.user = user;
      pr.body = pr.body.trimEnd();
      await store.query(
        "UPDATE lux_repair_approvals SET expires_at=now() WHERE run_id=$1",
        [runId],
      );
      const before = writes;
      pr.head.sha = base;
      assert.equal((await call({ ...prepare, retry: true })).status, 409);
      pr.head.sha = sha;
      pr.base.sha = sha;
      await bumpFindingRevision(store, project.id);
      const recovered = await call({ ...prepare, retry: true });
      assert.equal(recovered.status, 200, recovered.text);
      assert.equal(writes, before);
      moved = true;
    }
    const result = await call(publish);
    assert.equal(result.status, 200, JSON.stringify([result, competing]));
    const written = writes;
    assert.equal((await call(publish)).text, result.text);
    assert.equal(writes, written);
    assert.equal(posts, 1);
    assert.equal(forkPosts, index && scenario !== "retention" ? 0 : 2);
    assert(!result.text.includes("clerk:"));
    assert.equal(reviewEvidence(pr.body, tip)?.commit, tip);
    assert.equal(reviewEvidence(pr.body, base), null);
    assert.equal(JSON.parse(result.text).url, pr.html_url);
    const audit = (
      await store.query(
        "SELECT * FROM lux_repair_approvals WHERE owner=$1 AND run_id=$2",
        [owner, runId],
      )
    ).rows[0];
    assert.equal(audit.approver, actor);
    assert.equal(audit.github_id, String(pr.id));
    assert.equal(audit.artifact, null);
    assert.equal(audit.lease, null);
    const publication = (
      await reviewPublications(store, "acme/shop", [pr.number])
    ).get(pr.number)!;
    assert.equal(publication.run_id, runId);
    assert.equal(publication.finding_id, finding.id);
    assert.equal(publication.github_id, String(pr.id));
    assert(!JSON.stringify(await store.get("run", runId)).includes(token));
    const tick = () =>
      refreshOutcomes(db.pool, Date.now() + 5000, async (url, init) => {
        assert(!new Headers(init?.headers).has("authorization"));
        return Response.json(String(url).includes("/timeline") ? [] : pr);
      });
    for (const [step, state] of [
      "open",
      "closed",
      "open",
      "merged",
    ].entries()) {
      pr.updated_at = "2026-01-0" + (step + 1) + "T00:00:00Z";
      pr.merged = state === "merged";
      pr.state = state === "merged" ? "closed" : state;
      pr.closed_at = pr.state === "closed" ? pr.updated_at : null;
      if (state === "merged") {
        pr.merged_at = pr.updated_at;
        pr.merge_commit_sha = sha;
      }
      if (step === 3 && index)
        await store.query(
          "UPDATE lux_outcome_pulls SET due_at=now() WHERE owner=$1",
          [owner],
        );
      else if (step)
        for (let i = 0; i < 2; i++)
          await receiveGithubWebhook(store, "pull_request", {
            action: step === 2 ? "reopened" : "closed",
            installation: { id: 1 },
            repository: repo,
            pull_request: pr,
          });
      await tick();
      const tracked = await store.query(
        `SELECT p.state,p.github_id,b.result,b.author,b.title
         FROM lux_outcome_pulls p LEFT JOIN lux_benchmark_results b
           ON b.pull_id=p.id AND b.run_id=$2 AND b.finding_id=$3
         WHERE p.owner=$1`,
        [owner, source.id, finding.id],
      );
      assert.deepEqual(tracked.rows, [
        {
          state,
          github_id: String(pr.id),
          result: "confirmed",
          author: publisher,
          title: pr.title,
        },
      ]);
    }
    if (scenario === "retention") {
      await store.update("run", source.id, {
        completedAt: new Date(Date.now() - 32 * 86400000).toISOString(),
      });
      await deleteExpiredEvidence();
      for (const table of [
        "lux_repair_approvals",
        "lux_outcome_publications",
      ]) {
        assert.equal(
          (
            await store.query(
              `SELECT FROM ${table} WHERE owner=$1 AND run_id=$2`,
              [owner, runId],
            )
          ).rowCount,
          0,
        );
      }
    }
    api.mock.restore();
  }
});
