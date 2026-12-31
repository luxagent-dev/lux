// Failures: opening a bug's saved proof reads every record of its run; proof from
// another run or account is returned; a deleted or malformed ID fails the read;
// proof loses its saved order; expired proof is shown.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import {
  findingRecording,
  findingReproduction,
} from "../src/finding-reproduction.ts";
import { findingReport } from "../src/finding-report.ts";

test(
  "a bug's saved proof is read without the rest of its run",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url.href });
    const schema = "bug_evidence_" + randomUUID().replaceAll("-", "");
    await admin.query("CREATE SCHEMA " + schema);
    url.searchParams.set("options", "-c search_path=" + schema);
    process.env.DATABASE_URL = url.href;
    const pool = new Pool({ connectionString: url.href });
    const store = new PostgresStore("test:proof", pool);
    try {
      await migrate(pool);
      const save = async (
        kind: string,
        data: Record<string, unknown>,
        owner = store.owner,
      ) => {
        const id = randomUUID();
        await pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
          [
            owner,
            kind,
            id,
            { id, createdAt: new Date().toISOString(), ...data },
          ],
        );
        return id;
      };
      const run = () =>
        save("run", {
          state: "completed",
          completedAt: new Date().toISOString(),
        });
      const evidence = (runId: string, body: string, owner?: string) =>
        save(
          "evidence",
          {
            runId,
            kind: "http",
            phase: "explore",
            action: {},
            observation: { url: "https://shop.test/", body },
          },
          owner,
        );
      const runId = await run();
      const first = await evidence(runId, "first");
      for (let index = 0; index < 300; index++)
        await evidence(runId, `unrelated ${index}`);
      const second = await evidence(runId, "second");
      const elsewhere = await evidence(await run(), "another run");
      const foreign = await evidence(runId, "another account", "test:other");
      const projectId = await save("project", { name: "Shop" });
      const findingId = await save("finding", {
        runId,
        projectId,
        title: "Checkout fails",
        status: "confirmed",
        surface: "/checkout",
        // Out of order, with IDs that no longer lead anywhere.
        evidenceIds: [
          second,
          elsewhere,
          foreign,
          randomUUID(),
          "legacy-id",
          first,
        ],
        reportAttachments: [{ evidenceId: second, kind: "network" }],
      });

      let rows = 0;
      const query = store.query.bind(store);
      t.mock.method(store, "query", async (sql: string, values: unknown[]) => {
        const result = await query(sql, values);
        rows += result.rows.length;
        return result;
      });
      const read = async <T>(action: () => Promise<T>) => {
        rows = 0;
        const value = await action();
        assert(rows < 30, `Three linked records took ${rows} rows`);
        return value;
      };
      const reproduction = await read(() =>
        findingReproduction(store, findingId),
      );
      assert.deepEqual(
        reproduction.detail.evidence.map((item) => [
          item.id,
          item.observation.body,
        ]),
        [
          [first, "first"],
          [second, "second"],
        ],
      );
      assert.equal(reproduction.detail.expired, false);
      assert.deepEqual(await read(() => findingRecording(store, findingId)), {
        recording: undefined,
        expired: false,
      });
      const report = await read(() => findingReport(store, findingId));
      assert.equal(report.attachments.length, 1);

      await pool.query(
        `UPDATE lux_records SET data=data||jsonb_build_object('completedAt',$2::text) WHERE id=$1`,
        [runId, new Date(Date.now() - 31 * 86400000).toISOString()],
      );
      const expired = await findingReproduction(store, findingId);
      assert.deepEqual(expired.detail.evidence, []);
      assert.equal(expired.detail.expired, true);

      const none = await save("finding", {
        runId,
        projectId,
        title: "No proof",
        status: "suspected",
        surface: "/",
        evidenceIds: [],
      });
      const empty = await findingReproduction(store, none);
      assert.deepEqual(empty.detail.evidence, []);
      assert.equal(empty.detail.expired, false);
    } finally {
      await pool.end();
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
      await admin.end();
    }
  },
);
