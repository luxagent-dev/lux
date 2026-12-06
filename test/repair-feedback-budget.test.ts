// Failures: one tick polls all historical PRs, failures starve other findings,
// cooldown never expires, closed PRs never get checked again, expired work starts
// network calls, or slow GitHub reads exceed the dispatch deadline.
// Due -> claimed (save check clock) -> cooling after success or failure;
// cooling + five minutes -> due. Ineligible latest attempts never enter the queue.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";
import { enqueueRepairFeedback } from "../src/repair-dispatch.ts";

test(
  "repair feedback rotates bounded checks and respects a shared deadline",
  { skip: !process.env.LUX_TEST_DATABASE_URL, timeout: 10000 },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const schema = "feedback_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: url.href });
    await admin.query("CREATE SCHEMA " + schema);
    url.searchParams.set("options", "-c search_path=" + schema);
    const pool = new Pool({ connectionString: url.href });
    const store = new PostgresStore("feedback:test", pool);
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const reads: string[] = [];
    let fail = false,
      slow = false;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        assert.equal(new URL(request.url).hostname, "api.github.com");
        const path = new URL(request.url).pathname;
        if (path === "/user/installations")
          return Response.json({
            installations: [
              {
                id: 42,
                permissions: { contents: "write", pull_requests: "write" },
              },
            ],
          });
        assert.match(path, /\/pulls\/\d+$/);
        reads.push(path);
        if (slow) {
          await new Promise<void>((_resolve, reject) => {
            request.signal.addEventListener(
              "abort",
              () => reject(request.signal.reason),
              { once: true },
            );
            request.signal.throwIfAborted();
          });
        }
        if (fail) throw new Error("GitHub temporarily unavailable");
        return Response.json({
          number: Number(path.split("/").at(-1)),
          title: "Repair checkout",
          html_url: `https://github.com/acme/shop/pull/${path.split("/").at(-1)}`,
          created_at: "2026-10-27T00:00:00Z",
          user: { login: "lux" },
          base: { ref: "main", repo: { full_name: "acme/shop" } },
          state: "closed",
          head: { sha: "a".repeat(40) },
        });
      },
    );
    try {
      await migrate(pool);
      const project = randomUUID();
      await store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,$3)",
        [
          store.owner,
          project,
          {
            repairSettings: {
              enabled: true,
              repository: "acme/shop",
              installationId: 42,
            },
          },
        ],
      );
      await store.query(
        "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,42,'fixture',1,$2)",
        [
          store.owner,
          seal("synthetic-github-token", `${store.owner}:42:github:access`),
        ],
      );
      const ids: string[] = [];
      for (let index = 0; index < 4; index++) {
        const id = randomUUID();
        ids.push(id);
        await store.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
          [
            store.owner,
            id,
            {
              id,
              state: "completed",
              repair: {
                findingId: randomUUID(),
                revision: 1,
                repository: "acme/shop",
              },
              repairResult: { number: 100 + index, commit: "a".repeat(40) },
              snapshot: { project: { id: project }, agent: {} },
            },
          ],
        );
      }
      for (let index = 0; index < 4; index++) {
        const before = reads.length;
        await enqueueRepairFeedback(store);
        assert.equal(
          reads.length - before,
          1,
          "One tick must check one published repair",
        );
      }
      assert.equal(new Set(reads).size, 4, "Every due finding gets a turn");
      await enqueueRepairFeedback(store);
      assert.equal(reads.length, 4, "Recently checked PRs stay dormant");
      await store.query(
        "UPDATE lux_records SET data=data || '{\"repairFeedbackCheckedAt\":0}'::jsonb WHERE owner=$1 AND kind='run'",
        [store.owner],
      );
      fail = true;
      await assert.rejects(
        enqueueRepairFeedback(store),
        /temporarily unavailable/,
      );
      fail = false;
      await enqueueRepairFeedback(store);
      assert.notEqual(
        reads.at(-1),
        reads.at(-2),
        "A failed PR read must not starve the next finding",
      );
      const beforeDeadline = reads.length;
      await enqueueRepairFeedback(store, Date.now() - 1);
      assert.equal(reads.length, beforeDeadline);
      slow = true;
      const start = Date.now();
      await assert.rejects(enqueueRepairFeedback(store, Date.now() + 50));
      assert(
        Date.now() - start < 1000,
        "Slow GitHub reads must use the shared deadline",
      );
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/repair-feedback-budget.json",
        JSON.stringify(
          {
            command:
              "LUX_TEST_DATABASE_URL=<disposable database> node --test test/repair-feedback-budget.test.ts",
            publishedRepairs: ids.length,
            firstPassChecks: 4,
            checksPerTick: 1,
            cooldown: true,
            failedReadRotates: true,
            expiredDeadlineStartsNoReads: true,
            slowReadMs: Date.now() - start,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
      await admin.end();
    }
  },
);
