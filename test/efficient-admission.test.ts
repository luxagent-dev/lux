// Failure modes: idle polling reads all history; latest repair selection crosses
// findings or owners; batched cleanup drops a run, session, vault, or resource;
// credential writes succeed with unfinished cleanup or grow reads per past run.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { prepareRepair } from "../src/repair.ts";
import { repairSettingsSchema } from "../src/repair-plan.ts";
import {
  enqueueAutomaticRepairs,
  enqueueRepairFeedback,
} from "../src/repair-dispatch.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { readLogin } from "../src/login-credentials.ts";

test(
  "repair and credential admission read only the required history",
  {
    skip: !process.env.LUX_TEST_DATABASE_URL,
  },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `admission_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    const pool = database();
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    await migrate(pool);
    const store = new PostgresStore(`admission:${randomUUID()}`);
    const project = await store.insert("project", {
      ...projectSchema.parse({ origin: "https://example.test" }),
      repairSettings: repairSettingsSchema.parse({
        enabled: true,
        repository: "acme/shop",
      }),
    });
    const agent = await store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, mode: "vanilla" }),
    );
    const source = await store.insert("run", {
      agentId: agent.id,
      snapshot: { project, agent },
      execution: "openai_hosted",
      state: "completed",
      phase: "explore",
      actions: 0,
      verifierSessionIds: [],
      deadline: Date.now(),
      cleanPasses: 0,
      discoveryVersion: 1,
    });
    const receipt: Record<string, unknown> = {};

    await t.test("idle repair admission never reads run history", async () => {
      const list = t.mock.method(store, "list", () => {
        throw new Error("Unbounded record list");
      });
      try {
        assert.equal(await enqueueAutomaticRepairs(store), 0);
      } finally {
        list.mock.restore();
      }
    });

    await t.test(
      "repair dispatch selects relevant history and newest attempts",
      async () => {
        const finding = await store.insert("finding", {
          runId: source.id,
          projectId: project.id,
          title: "Already attempted",
          severity: "high",
          surface: "/",
          expected: "Loads",
          actual: "Error",
          steps: "Open",
          basis: "Public page",
          evidenceIds: [],
          status: "confirmed",
          fingerprint: randomUUID(),
        });
        const repair = { findingId: finding.id, revision: 1 };
        for (const [state, result] of [
          ["completed", { number: 123, commit: "a".repeat(40) }],
          ["failed", undefined],
        ] as const) {
          const id = randomUUID();
          await store.query(
            "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
            [
              store.owner,
              id,
              JSON.stringify({
                ...source,
                id,
                state,
                repair,
                repairResult: result,
              }),
            ],
          );
        }
        const list = t.mock.method(store, "list", () => {
          throw new Error("Unbounded record list");
        });
        const network = t.mock.method(globalThis, "fetch", () => {
          throw new Error("An older repair must not request GitHub feedback");
        });
        try {
          assert.equal(await enqueueAutomaticRepairs(store), 0);
          await enqueueRepairFeedback(store);
          assert.equal(network.mock.callCount(), 0);
          receipt.repairHistoryLists = 0;
        } finally {
          network.mock.restore();
          list.mock.restore();
        }
      },
    );

    await t.test(
      "repair preparation selects the latest matching attempt",
      async () => {
        const finding = await store.insert("finding", {
          runId: source.id,
          projectId: project.id,
          title: "Checkout fails",
          severity: "high",
          surface: "https://example.test/checkout",
          expected: "Loads",
          actual: "Error",
          steps: "Open checkout",
          basis: "Public checkout",
          evidenceIds: [],
          status: "confirmed",
          fingerprint: randomUUID(),
        });
        const github = async (path: string) =>
          path.endsWith("/git/ref/heads/main")
            ? { object: { sha: "a".repeat(40) } }
            : {
                default_branch: "main",
                private: false,
                permissions: { push: true },
                full_name: "acme/shop",
              };
        const list = t.mock.method(store, "list", () => {
          throw new Error("Unbounded record list");
        });
        try {
          const initial = await prepareRepair(
            store,
            { findingId: finding.id },
            github,
          );
          assert.equal(initial.repair.revision, 1);
          for (const [date, revision] of [
            ["2026-01-02", 2],
            ["2026-01-01", 1],
          ] as const) {
            const id = randomUUID();
            await store.query(
              "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
              [
                store.owner,
                id,
                JSON.stringify({
                  ...source,
                  id,
                  createdAt: `${date}T00:00:00.000Z`,
                  repair: { ...initial.repair, revision },
                }),
              ],
            );
          }
          const prepared = await prepareRepair(
            store,
            { findingId: finding.id, retry: true },
            github,
          );
          assert.equal(prepared.repair.revision, 3);
          await assert.rejects(
            prepareRepair(store, { findingId: finding.id }, github),
            /already has a fix attempt/i,
          );
        } finally {
          list.mock.restore();
        }
      },
    );

    await t.test(
      "credential updates batch cleanup without weakening its checks",
      async () => {
        const runs = [];
        for (let i = 0; i < 25; i++) {
          const id = randomUUID();
          runs.push(id);
          await store.query(
            "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
            [store.owner, id, JSON.stringify({ ...source, id })],
          );
        }
        const api = (password: string) =>
          hostedAPI(
            new Request(
              `https://lux.test/api/v1/projects/${project.id}/login-credentials`,
              {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ username: "customer", password }),
              },
            ),
            store.owner,
            { id: "test", owner: store.owner, scopes: ["credentials"] },
            store,
          );
        const query = PostgresStore.prototype.query;
        let reads = 0;
        const tracking = t.mock.method(
          PostgresStore.prototype,
          "query",
          function (this: PostgresStore, sql: string, values: unknown[] = []) {
            if (/^SELECT/i.test(sql.trim())) reads++;
            return query.call(this, sql, values);
          },
        );
        try {
          assert.equal((await api("first-password")).status, 200);
          assert(
            reads <= 15,
            `Credential update issued ${reads} reads for 28 completed runs`,
          );
          receipt.credentialReads = reads;
        } finally {
          tracking.mock.restore();
        }
        const id = runs[0]!;
        await store.query(
          "UPDATE lux_records SET data=data || $3::jsonb WHERE owner=$1 AND id=$2",
          [store.owner, id, JSON.stringify({ sessionId: "untracked" })],
        );
        await assert.rejects(api("blocked-password"), /cleanup/i);
        assert.equal(
          (await readLogin(store, project.id))?.password,
          "first-password",
        );
        await store.query(
          "UPDATE lux_records SET data=data-'sessionId' WHERE owner=$1 AND id=$2",
          [store.owner, id],
        );
        const resource = await store.insert("resource", {
          runId: id,
          contextId: randomUUID(),
          phase: "explore",
          state: "pending",
          label: "Temporary cart",
          method: "DELETE",
          url: "https://example.test/cart/1",
          verifyUrl: "https://example.test/cart/1",
          absentStatus: 404,
          identity: "customer",
        });
        await assert.rejects(api("blocked-password"), /cleanup/i);
        await store.update("resource", resource.id, { state: "complete" });
        assert.equal((await api("second-password")).status, 200);
        assert.equal(
          (await readLogin(store, project.id))?.password,
          "second-password",
        );
      },
    );
    await mkdir("test-results/efficient-admission", { recursive: true });
    await writeFile(
      "test-results/efficient-admission/receipt.json",
      JSON.stringify(receipt, null, 2) + "\n",
    );
  },
);
