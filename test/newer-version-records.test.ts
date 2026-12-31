// Failures: a finding whose tracker request someone cleared in a newer version
// is filed again, or loses that mark, when this version saves the finding or
// dispatches; a merged fix that waits for its own deployment is checked after
// another one; a deleted account keeps its profile or issue settings.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import {
  ERASABLE_DELETED_ACCOUNT,
  requestAccountDeletion,
} from "../src/account-openai.ts";
import { dispatch } from "../src/dispatch.ts";
import type { WorkerHost } from "../src/worker-host.ts";
import { projectSchema } from "../src/domain.ts";
import { checkFixesAfterDeploy } from "../src/fix-request.ts";

test(
  "records saved by a newer version keep their meaning",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    Object.assign(process.env, {
      DATABASE_URL: db.url,
      APP_ORIGIN: "https://lux.test",
      LUX_RUNTIME: "hosted",
      LUX_TEST_TRANSPORT: "1",
      LUX_CSRF_SECRET: "fixture",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    const pool = database();
    const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
    const { owner } = store;
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: string | URL) => {
      requests.push(String(input));
      return Response.json({}, { status: 503 });
    });
    const now = new Date().toISOString();
    const finding = async (projectId: string, data: object = {}) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
        [
          owner,
          id,
          {
            id,
            projectId,
            runId: randomUUID(),
            createdAt: now,
            status: "confirmed",
            severity: "high",
            ...data,
          },
        ],
      );
      return id;
    };
    try {
      const project = await store.insert(
        "project",
        projectSchema.parse({ name: "Shop", origin: "https://shop.test" }),
      );
      await t.test("a cleared request stays cleared", async () => {
        await pool.query(
          `INSERT INTO lux_issue_routes(owner,project_id,actor,tracker,destination,label,connection,mode)
           VALUES($1,$2,$1,'linear','team','Team','connection','all')`,
          [owner, project.id],
        );
        const id = await finding(project.id);
        const { rowCount } = await pool.query(
          "UPDATE lux_issue_deliveries SET state='cleared',due=now()-interval '1 hour' WHERE owner=$1 AND finding_id=$2",
          [owner, id],
        );
        assert.equal(rowCount, 1);
        await store.update("finding", id, { status: "candidate" });
        await store.update("finding", id, { status: "confirmed" });
        const host: WorkerHost = {
          list: async () => [],
          get: async () => null,
          create: async () => assert.fail("Nothing here starts a worker"),
          destroy: async () => {},
        };
        await dispatch(host);
        const { rows } = await pool.query(
          `SELECT state,attempts,
             (SELECT count(*)::int FROM lux_linear_creations WHERE owner=$1)
             +(SELECT count(*)::int FROM lux_jira_creations WHERE owner=$1) AS sent
           FROM lux_issue_deliveries WHERE owner=$1`,
          [owner],
        );
        assert.deepEqual(rows, [{ state: "cleared", attempts: 0, sent: 0 }]);
        assert.deepEqual(
          requests.filter((url) => /linear|atlassian/.test(url)),
          [],
        );
      });

      await t.test("a merged fix waits for its own deployment", async () => {
        const merged = await finding(project.id, {
          fixRequest: {
            requestedAt: now,
            requestedBy: "lux",
            mergedRepository: "acme/shop",
            mergedRepositoryId: 5,
            mergedAt: now,
            mergeCommit: "b".repeat(40),
            mergedRevision: "a".repeat(40),
          },
        });
        const marked = await finding(project.id, {
          fixRequest: { requestedAt: now, requestedBy: owner },
        });
        const checked: string[] = [];
        const started = await checkFixesAfterDeploy(
          store,
          project.id,
          "12",
          async (_, { id }) => {
            checked.push(id);
            return undefined!;
          },
        );
        assert.deepEqual(checked, [marked]);
        assert.deepEqual(started, [marked]);
        const { fixRequest } = await store.get("finding", merged);
        assert.equal(fixRequest!.autoCheckedAt, undefined);
      });

      await t.test("account deletion erases newer records", async () => {
        const profile =
          "INSERT INTO lux_personal_profiles(owner,name) VALUES($1,'Name')";
        await pool.query(profile, [owner]);
        await pool.query(
          "INSERT INTO lux_issue_activity(owner,project_id,access_id,operation,outcome) VALUES($1,$2,'a','preview','ok')",
          [owner, project.id],
        );
        await requestAccountDeletion(store);
        const { rows } = await pool.query(
          `SELECT (SELECT count(*)::int FROM lux_personal_profiles WHERE owner=$1) AS profiles,
             (SELECT count(*)::int FROM lux_issue_activity WHERE owner=$1) AS activity,
             (SELECT count(*)::int FROM lux_issue_routes WHERE owner=$1) AS routes,
             (SELECT count(*)::int FROM lux_issue_deliveries WHERE owner=$1) AS deliveries`,
          [owner],
        );
        assert.deepEqual(rows, [
          { profiles: 0, activity: 0, routes: 0, deliveries: 0 },
        ]);
        // A profile left behind makes the account due for another cleanup.
        await pool.query(profile, [owner]);
        const due = await pool.query(
          `SELECT 1 FROM lux_openai_keys k WHERE k.owner=$1 AND ${ERASABLE_DELETED_ACCOUNT}`,
          [owner],
        );
        assert.equal(due.rowCount, 1);
      });
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
