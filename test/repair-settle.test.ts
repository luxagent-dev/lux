// A fix that ended while publishing is settled from GitHub before a retry. Real
// PostgreSQL and the production API; GitHub is simulated and answers reads only,
// so any write to GitHub fails the test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { Pool } from "pg";
import { database, PostgresStore } from "../src/postgres.ts";
import { migrate } from "../scripts/migrate.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { customerRequest } from "../src/customer-requests.ts";
import { dispatch, nextDispatchDue } from "../src/dispatch.ts";
import { settleStuckRepair, SETTLE_AFTER_MS } from "../src/repair-settle.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import type { Run } from "../src/domain.ts";
import { seal, unseal } from "../src/secrets.ts";

const base = "a".repeat(40);
const checked = "c".repeat(40);
const other = "e".repeat(40);
const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60000).toISOString();

test(
  "a fix that ended while publishing is settled from GitHub",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `settle_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_RUNTIME: "hosted",
      LUX_TEST_TRANSPORT: "1",
      APP_ORIGIN: "https://lux.example.test",
      LUX_CSRF_SECRET: "fixture",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "fixture",
      CLERK_SECRET_KEY: "fixture",
      CLERK_WEBHOOK_SIGNING_SECRET: "fixture",
      CRON_SECRET: "fixture",
      S3_BUCKET: "fixture",
      AWS_REGION: "us-east-1",
    });
    const pool = database();
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    await migrate(pool);
    t.mock.method(S3Client.prototype, "send", async () => ({}));
    const store = new PostgresStore("settle-test:" + randomUUID());

    type Pull = Record<string, unknown>;
    let github: {
      refs: { ref: string; object: { sha: string } }[];
      pulls: Pull[];
      // Answers every request whose path contains the key.
      fail?: [path: string, status: number];
      push?: boolean;
    };
    let reads: string[] = [];
    const transport = globalThis.fetch;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        const { hostname, pathname, search } = new URL(request.url);
        if (hostname !== "api.github.com") return transport(input, init);
        assert.equal(request.method, "GET", "Settling must never write");
        reads.push(pathname + search);
        if (github.fail && pathname.includes(github.fail[0]))
          return new Response("{}", { status: github.fail[1] });
        if (pathname === "/user/installations")
          return Response.json({
            installations: [
              {
                id: 42,
                permissions: { contents: "write", pull_requests: "write" },
              },
            ],
          });
        if (pathname === "/repos/acme/shop")
          return Response.json({
            full_name: "acme/shop",
            default_branch: "main",
            private: false,
            permissions: { push: github.push ?? true },
          });
        if (pathname.endsWith("/git/ref/heads/main"))
          return Response.json({ object: { sha: base } });
        if (pathname.includes("/git/matching-refs/heads/lux/fix-"))
          return Response.json(github.refs);
        if (pathname.endsWith("/pulls")) return Response.json(github.pulls);
        if (/\/pulls\/\d+$/.test(pathname))
          return Response.json(github.pulls[0]);
        throw new Error("Unexpected GitHub read: " + pathname);
      },
    );
    const lines: string[] = [];
    for (const level of ["log", "warn", "error"] as const)
      t.mock.method(console, level, (...parts: unknown[]) => {
        lines.push(parts.map(String).join(" "));
      });
    const outcomes = () =>
      lines
        .filter((line) => line.includes("repair.settled"))
        .map((line) => JSON.parse(line).detail as Record<string, unknown>);

    await store.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [store.owner, seal("sk-test-settle", `${store.owner}:openai`)],
    );
    await store.query(
      "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,42,'acme',1,$2)",
      [store.owner, seal("github-access", `${store.owner}:42:github:access`)],
    );
    const project = await store.insert("project", {
      ...projectSchema.parse({ origin: "https://shop.example" }),
      repairSettings: {
        enabled: true,
        repository: "acme/shop",
        installationId: 42,
        maxMinutes: 5,
        maxCostCents: 50,
        startScript: "dev",
        checkScripts: ["test"],
        sourcePaths: ["src"],
      },
    });
    const agent = await store.insert(
      "agent",
      agentSchema.parse({ mode: "first", projectId: project.id }),
    );
    const run = {
      agentId: agent.id,
      snapshot: { project, agent },
      execution: "openai_hosted" as const,
      phase: "explore" as const,
      actions: 0,
      cleanPasses: 0,
      discoveryVersion: 0,
      verifierSessionIds: [],
      deadline: Date.now(),
    };
    const source = await store.insert("run", { ...run, state: "completed" });

    // A stuck attempt at a new bug, and GitHub as that attempt left it.
    const stuck = async (
      changes: Partial<Run> = {},
      plan: Partial<NonNullable<Run["repair"]>> = {},
    ) => {
      // Reset earlier publications along with their pending GitHub checks.
      await store.query("DELETE FROM lux_outcome_pulls WHERE owner=$1", [
        store.owner,
      ]);
      await store.query(
        "UPDATE lux_records SET data=(data-'repairResult')||'{\"state\":\"stopped\",\"repairPublishing\":false}' WHERE owner=$1 AND kind='run'",
        [store.owner],
      );
      const finding = await store.insert("finding", {
        runId: source.id,
        projectId: project.id,
        status: "confirmed",
        severity: "medium",
        title: "Keep the latest color",
        expected: "Green remains selected",
        actual: "Red replaces green",
        basis: "Latest explicit choice",
        surface: "/",
        steps: "Paste red, then green",
        evidenceIds: [],
        fingerprint: randomUUID(),
        assertion: { field: "body", operator: "contains", value: "green" },
        verifiedAt: new Date().toISOString(),
      });
      const branch = `lux/fix-${finding.id}`;
      const attempt = await store.insert("run", {
        ...run,
        state: "completed",
        completedAt: minutesAgo(60),
        error:
          "Lux did not publish this fix: A prior publication has an unknown result.",
        repairPublishing: true,
        repair: {
          findingId: finding.id,
          repository: "acme/shop",
          baseBranch: "main",
          baseSha: base,
          startSha: base,
          branch,
          title: finding.title,
          expected: finding.expected,
          actual: finding.actual,
          steps: finding.steps,
          revision: 1,
          ...plan,
        },
        ...changes,
      });
      github = { refs: [], pulls: [] };
      reads = [];
      const on = (sha: string) => {
        github.refs = [{ ref: `refs/heads/${branch}`, object: { sha } }];
      };
      const pull = (sha: string, more: Pull = {}): Pull => ({
        id: 808,
        number: 123,
        title: finding.title,
        state: "open",
        draft: true,
        body: `"commit": "${sha}"`,
        html_url: "https://github.com/acme/shop/pull/123",
        created_at: "2026-10-27T00:00:00Z",
        user: { login: "lux" },
        head: { ref: branch, sha },
        base: { ref: "main", repo: { full_name: "acme/shop" } },
        ...more,
      });
      return { finding, attempt, branch, on, pull };
    };
    const access = { owner: store.owner, id: "test", scopes: ["read", "run"] };
    const retry = async (findingId: string, who = access) => {
      let response: Response;
      try {
        response = await hostedAPI(
          new Request(
            `https://lux.example.test/api/v1/findings/${findingId}/repair`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ retry: true }),
            },
          ),
          who.owner,
          who,
          new PostgresStore(who.owner),
        );
      } catch (error) {
        response = failure(error);
      }
      return {
        status: response.status,
        body: (await response.json()) as Run & { error?: string },
      };
    };
    const attempts = async (findingId: string) =>
      (await store.list("run")).filter(
        (item) => item.repair?.findingId === findingId,
      );
    const staysBlocked = async (
      { finding, attempt }: Awaited<ReturnType<typeof stuck>>,
      message: RegExp,
    ) => {
      const result = await retry(finding.id);
      assert.equal(result.status, 409);
      assert.match(result.body.error!, message);
      const saved = await store.get("run", attempt.id);
      assert.equal(saved.repairPublishing, true);
      assert(!saved.repairResult);
      assert.equal((await attempts(finding.id)).length, 1);
      return saved;
    };

    await t.test("nothing on GitHub: the retry runs", async () => {
      const item = await stuck();
      const result = await retry(item.finding.id);
      assert.equal(result.status, 201, result.body.error);
      assert.equal(result.body.repair!.revision, 2);
      const saved = await store.get("run", item.attempt.id);
      assert.equal(saved.repairPublishing, false);
      assert.match(saved.error!, /Nothing from this fix reached GitHub/);
      assert(reads.some((path) => path.includes("state=all")));
    });

    await t.test("the exact PR exists: it becomes the result", async () => {
      const item = await stuck({ repairCommit: checked });
      item.on(checked);
      github.pulls = [item.pull(checked)];
      const result = await retry(item.finding.id);
      assert.equal(result.status, 200, result.body.error);
      assert.equal(result.body.id, item.attempt.id);
      assert.deepEqual(result.body.repairResult, {
        number: 123,
        url: "https://github.com/acme/shop/pull/123",
        commit: checked,
        state: "draft",
      });
      assert(!result.body.error);
      const publication = await store.query(
        `SELECT p.github_id,l.finding_id,l.commit_sha FROM lux_outcome_publications l JOIN lux_outcome_pulls p ON p.id=l.pull_id WHERE l.owner=$1 AND l.run_id=$2`,
        [store.owner, item.attempt.id],
      );
      assert.deepEqual(publication.rows, [
        { github_id: "808", finding_id: item.finding.id, commit_sha: checked },
      ]);
      assert((await nextDispatchDue(null))! <= Date.now());
      assert.equal((await attempts(item.finding.id)).length, 1);
    });

    await t.test("anything else on GitHub stays blocked", async (t) => {
      type Item = Awaited<ReturnType<typeof stuck>>;
      const cases: [string, Partial<Run>, (item: Item) => void, RegExp][] = [
        [
          "a PR from before Lux saved the commit",
          {},
          (item) => {
            item.on(checked);
            github.pulls = [item.pull(checked)];
          },
          /can't confirm that pull request #123/,
        ],
        [
          "a branch without a PR",
          { repairCommit: checked },
          (item) => item.on(checked),
          /without a pull request/,
        ],
        [
          "a PR at another commit",
          { repairCommit: checked },
          (item) => {
            item.on(other);
            github.pulls = [item.pull(other)];
          },
          /can't confirm/,
        ],
        [
          "a closed or merged PR",
          { repairCommit: checked },
          (item) => {
            item.on(checked);
            github.pulls = [item.pull(checked, { state: "closed" })];
          },
          /changed or closed/,
        ],
        [
          "a closed PR whose branch was deleted",
          { repairCommit: checked },
          (item) => {
            github.pulls = [item.pull(checked, { state: "closed" })];
          },
          /changed or closed/,
        ],
        [
          "a PR into another branch",
          { repairCommit: checked },
          (item) => {
            item.on(checked);
            github.pulls = [
              item.pull(checked, {
                base: { ref: "next", repo: { full_name: "acme/shop" } },
              }),
            ];
          },
          /changed or closed/,
        ],
        [
          "a PR described for another commit",
          { repairCommit: checked },
          (item) => {
            item.on(checked);
            github.pulls = [item.pull(checked, { body: "Edited" })];
          },
          /can't confirm/,
        ],
        [
          "two PRs",
          { repairCommit: checked },
          (item) => {
            item.on(checked);
            github.pulls = [
              item.pull(checked),
              item.pull(checked, { number: 124 }),
            ];
          },
          /changed or closed/,
        ],
      ];
      for (const [name, changes, arrange, message] of cases)
        await t.test(name, async () => {
          const item = await stuck(changes);
          arrange(item);
          const saved = await staysBlocked(item, message);
          assert.match(saved.error!, message);
        });
    });

    await t.test("missing access is never read as an absence", async (t) => {
      for (const [name, change] of [
        ["repository not found", { fail: ["/repos/acme/shop", 404] }],
        ["no push access", { push: false }],
        ["signed out", { fail: ["/user/installations", 401] }],
        ["branches refused", { fail: ["/git/matching-refs", 403] }],
        ["pull requests not found", { fail: ["/pulls", 404] }],
        ["GitHub error", { fail: ["/pulls", 500] }],
      ] as [string, Partial<typeof github>][])
        await t.test(name, async () => {
          const item = await stuck();
          Object.assign(github, change);
          await staysBlocked(item, /couldn't read this repository/);
        });
    });

    await t.test("a later version is compared with its open PR", async () => {
      const later = {
        pullNumber: 123,
        startSha: other,
        revision: 2,
        feedback: "Keep it on reload too.",
      };
      const unchanged = await stuck({}, later);
      unchanged.on(other);
      github.pulls = [unchanged.pull(other)];
      const result = await retry(unchanged.finding.id);
      assert.equal(result.status, 201, result.body.error);
      // The retry continues the same PR instead of starting a second one.
      assert.equal(result.body.repair!.pullNumber, 123);
      assert.equal(result.body.repair!.startSha, other);
      assert.equal(result.body.repair!.feedback, later.feedback);
      assert.equal(result.body.repair!.revision, 3);

      const updated = await stuck({ repairCommit: checked }, later);
      updated.on(checked);
      github.pulls = [updated.pull(checked)];
      assert.equal((await retry(updated.finding.id)).status, 200);

      const closed = await stuck({}, later);
      closed.on(other);
      github.pulls = [closed.pull(other, { state: "closed" })];
      await staysBlocked(closed, /changed or closed/);

      const moved = await stuck({ repairCommit: checked }, later);
      moved.on(base);
      github.pulls = [moved.pull(base)];
      await staysBlocked(moved, /can't confirm/);

      await staysBlocked(await stuck({}, later), /missing on GitHub/);
    });

    await t.test("an active or just-ended run is left alone", async () => {
      const running = await stuck({ state: "running", completedAt: undefined });
      assert.equal((await retry(running.finding.id)).status, 409);
      assert.equal(
        await settleStuckRepair(store, Date.now() + 5000),
        undefined,
      );
      assert.deepEqual(
        reads.filter((path) => path.includes("lux/fix-")),
        [],
      );
      assert.equal(
        (await store.get("run", running.attempt.id)).repairPublishing,
        true,
      );
      const recent = await stuck({ completedAt: minutesAgo(5) });
      await staysBlocked(recent, /Try again in 10 minutes/);
      assert.deepEqual(reads, []);
    });

    await t.test("two retries at once start one new attempt", async () => {
      const item = await stuck();
      const results = await Promise.all([
        retry(item.finding.id),
        retry(item.finding.id),
      ]);
      assert.deepEqual(
        results.map((result) => result.status).sort(),
        [201, 409],
      );
      assert.equal((await attempts(item.finding.id)).length, 2);
    });

    await t.test("a run that changes during the read is kept", async () => {
      const item = await stuck();
      const result = {
        number: 9,
        url: "https://github.com/acme/shop/pull/9",
        commit: checked,
        state: "draft" as const,
      };
      const read = globalThis.fetch;
      const late = t.mock.method(
        globalThis,
        "fetch",
        async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          if (String(input).includes("/pulls?"))
            await store.update("run", item.attempt.id, {
              repairResult: result,
            });
          return read(input, init);
        },
      );
      try {
        assert.equal((await retry(item.finding.id)).status, 409);
      } finally {
        late.mock.restore();
      }
      const saved = await store.get("run", item.attempt.id);
      assert.deepEqual(saved.repairResult, result);
      assert.equal(saved.repairPublishing, true);
      assert.equal((await attempts(item.finding.id)).length, 1);
    });

    await t.test(
      "only someone who may start fixes can settle one",
      async () => {
        const item = await stuck();
        const readOnly = await retry(item.finding.id, {
          ...access,
          scopes: ["read"],
        });
        assert.equal(readOnly.status, 403);
        const outsider = "settle-other:" + randomUUID();
        const stranger = await retry(item.finding.id, {
          ...access,
          owner: outsider,
        });
        assert.equal(stranger.status, 404);
        assert.deepEqual(reads, []);
        assert.equal(
          (await store.get("run", item.attempt.id)).repairPublishing,
          true,
        );
      },
    );

    await t.test("the dispatcher settles stuck fixes by itself", async () => {
      const recent = await stuck({ completedAt: minutesAgo(10) });
      const due = (await nextDispatchDue(null))! - Date.now();
      assert(due > 4 * 60000 && due <= SETTLE_AFTER_MS, `due in ${due} ms`);
      assert.equal(
        await settleStuckRepair(store, Date.now() + 5000),
        undefined,
      );
      assert.deepEqual(reads, []);

      await store.update("run", recent.attempt.id, {
        completedAt: minutesAgo(60),
      });
      assert((await nextDispatchDue(null))! <= Date.now());
      assert.equal(await settleStuckRepair(store, Date.now() - 1), undefined);
      const settled = await settleStuckRepair(store, Date.now() + 5000);
      assert.equal(settled?.outcome, "cleared");
      assert.equal(
        (await store.get("run", recent.attempt.id)).repairPublishing,
        false,
      );
      assert.equal(
        await settleStuckRepair(store, Date.now() + 5000),
        undefined,
      );

      // One that needs a person is read once a day, not on every tick.
      const blocked = await stuck();
      blocked.on(checked);
      const first = await settleStuckRepair(store, Date.now() + 5000);
      assert.equal(first?.outcome, "needs_review");
      reads = [];
      assert.equal(
        await settleStuckRepair(store, Date.now() + 5000),
        undefined,
      );
      assert.deepEqual(reads, []);
      const next = (await store.get("run", blocked.attempt.id))
        .repairSettleAfter!;
      assert(next > Date.now() + 23 * 60 * 60000);
      assert((await nextDispatchDue(null))! > Date.now() + 60000);
      await store.update("run", blocked.attempt.id, {
        repairSettleAfter: Date.now() - 1,
      });
      github.refs = [];
      const second = await settleStuckRepair(store, Date.now() + 5000);
      assert.equal(second?.outcome, "cleared");

      // A failed read is tried again within the hour.
      const unread = await stuck();
      github.fail = ["/pulls", 502];
      const failed = await settleStuckRepair(store, Date.now() + 5000);
      assert.equal(failed?.outcome, "unavailable");
      const soon = (await store.get("run", unread.attempt.id))
        .repairSettleAfter!;
      assert(soon <= Date.now() + 60 * 60000);

      // The real dispatcher reaches it.
      const waiting = await stuck();
      await store.update("finding", waiting.finding.id, {
        repairAutoAttemptedAt: new Date().toISOString(),
      });
      await dispatch({
        list: async () => [],
        get: async () => null,
        create: async () => assert.fail("No worker is needed"),
        destroy: async () => {},
      });
      assert.equal(
        (await store.get("run", waiting.attempt.id)).repairPublishing,
        false,
      );
    });

    await t.test("a refused API retry keeps what it learned", async () => {
      const item = await stuck({ repairCommit: checked });
      item.on(checked);
      // The sign-in has expired. GitHub accepts its refresh token only once.
      await store.query(
        "UPDATE lux_github_installations SET expires_at=now()-interval '1 hour',refresh_box=$2 WHERE owner=$1",
        [store.owner, seal("refresh-1", `${store.owner}:42:github:refresh`)],
      );
      Object.assign(process.env, {
        GITHUB_APP_CLIENT_ID: "fixture",
        GITHUB_APP_CLIENT_SECRET: "fixture",
      });
      const read = globalThis.fetch;
      const renew = t.mock.method(
        globalThis,
        "fetch",
        async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
          String(input).includes("/login/oauth/access_token")
            ? Response.json({
                access_token: "access-2",
                refresh_token: "refresh-2",
                expires_in: 28800,
              })
            : read(input, init),
      );
      try {
        const response = await customerRequest(
          new Request(
            `https://lux.example.test/api/v1/findings/${item.finding.id}/repair`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "idempotency-key": randomUUID(),
              },
              body: JSON.stringify({ retry: true }),
            },
          ),
          access,
          (request, shared) => hostedAPI(request, store.owner, access, shared),
        );
        assert.equal(response.status, 409);
        assert.match((await response.json()).error, /without a pull request/);
      } finally {
        renew.mock.restore();
      }
      const saved = await store.get("run", item.attempt.id);
      assert.match(saved.error!, /without a pull request/);
      assert.equal(saved.repairPublishing, true);
      const { rows } = await store.query(
        "SELECT refresh_box FROM lux_github_installations WHERE owner=$1",
        [store.owner],
      );
      assert.equal(
        unseal(rows[0].refresh_box, `${store.owner}:42:github:refresh`),
        "refresh-2",
      );
    });

    await t.test("the log counts outcomes without naming anyone", () => {
      const seen = outcomes();
      for (const outcome of [
        "cleared",
        "published",
        "needs_review",
        "unavailable",
      ])
        assert(seen.some((item) => item.outcome === outcome));
      for (const source of ["retry", "background"])
        assert(seen.some((item) => item.source === source));
      assert(seen.some((item) => item.firstCheck === false));
      const text = lines
        .filter((line) => line.includes("repair.settled"))
        .join("\n");
      assert.doesNotMatch(text, /acme|shop|lux\/fix-/);
    });
  },
);
