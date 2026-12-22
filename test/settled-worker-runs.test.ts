// Runs from the retired worker machines stay "blocked" after their worker is
// removed, waiting for a person to review cleanup in the tested app. When Lux
// has already confirmed every cleanup step, nothing is left to review, yet the
// run counted as active forever and its evidence was never retired.
// Failures this checks, written before the migration:
// 1. A run ends while a cleanup item in the tested app is still pending.
// 2. A run ends while its worker is still present.
// 3. A run ends while a write's outcome is uncertain.
// 4. A run ends while a provider session is open, untracked, or still being
//    created, or while its credential vault is not deleted.
// 5. A run ends after cleanup was marked unconfirmed.
// 6. A hosted (native) run with no worker is changed.
// 7. A run that already ended gets a new end time or a second event.
// 8. The migration's rule differs from evaluateRunCleanup, the rule the app
//    uses for the same question.
// 9. Applying the migration twice changes anything.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { evaluateRunCleanup } from "../src/run-cleanup.ts";
import { runFinished } from "../src/run-transitions.ts";
import type { Run } from "../src/domain.ts";

const MIGRATION = 88;

test(
  "blocked worker runs end once Lux has confirmed all their cleanup",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const base = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(base.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const name = `lux_test_settled_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: base.toString() });
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(base);
    url.pathname = `/${name}`;
    const pool = new Pool({ connectionString: url.toString() });
    try {
      await migrate(pool);
      const owner = `clerk:settled-${randomUUID()}`;
      const ended = "2026-11-01T00:00:00.000Z";
      type Case = {
        name: string;
        run?: Record<string, unknown>;
        worker?: string | null;
        resource?: string;
        session?: "closed" | "open" | "untracked";
        ends: boolean;
      };
      const cases: Case[] = [
        {
          name: "settled",
          worker: "retired",
          resource: "complete",
          session: "closed",
          ends: true,
        },
        {
          name: "settled without resources or sessions",
          worker: "retired",
          ends: true,
        },
        {
          name: "pending cleanup item",
          worker: "retired",
          resource: "pending",
          ends: false,
        },
        { name: "worker still present", worker: "active", ends: false },
        {
          name: "uncertain write",
          worker: "retired",
          run: { uncertainWrite: true },
          ends: false,
        },
        {
          name: "open session",
          worker: "retired",
          session: "open",
          ends: false,
        },
        {
          name: "untracked session",
          worker: "retired",
          session: "untracked",
          ends: false,
        },
        {
          name: "session being created",
          worker: "retired",
          run: { sessionCreating: true },
          ends: false,
        },
        {
          name: "vault not deleted",
          worker: "retired",
          run: { apiVault: { state: "created" } },
          ends: false,
        },
        {
          name: "cleanup unconfirmed",
          worker: "retired",
          run: { cleanupUnconfirmedAt: ended },
          ends: false,
        },
        {
          name: "hosted run without a worker",
          worker: null,
          run: { snapshot: { agent: { mode: "vanilla" }, project: {} } },
          ends: false,
        },
        {
          name: "already ended",
          worker: "retired",
          run: { completedAt: ended },
          ends: false,
        },
      ];
      const ids = new Map<string, string>();
      for (const item of cases) {
        const id = randomUUID();
        ids.set(item.name, id);
        const sessionId = item.session ? `session-${id}` : undefined;
        await pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
          [
            owner,
            id,
            {
              id,
              state: "blocked",
              phase: "explore",
              error: "Worker process exited before completion with code 1.",
              createdAt: "2026-10-27T17:18:08.011Z",
              updatedAt: "2026-10-27T17:21:03.867Z",
              snapshot: { agent: { mode: "first" }, project: {} },
              verifierSessionIds: [],
              ...(sessionId ? { sessionId } : {}),
              ...item.run,
            },
          ],
        );
        if (item.worker)
          await pool.query(
            `INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,expires_at,state)
             VALUES($1,$2,'','',$3,now(),$4)`,
            [id, owner, randomUUID(), item.worker],
          );
        if (item.session && item.session !== "untracked")
          await pool.query(
            "INSERT INTO lux_sessions(session_id,run_id,owner,closed) VALUES($1,$2,$3,$4)",
            [sessionId, id, owner, item.session === "closed"],
          );
        if (item.resource) {
          const resource = randomUUID();
          await pool.query(
            "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'resource',$2,$3)",
            [
              owner,
              resource,
              { id: resource, runId: id, state: item.resource },
            ],
          );
        }
      }
      const read = async (id: string) => {
        const run = (
          await pool.query(
            "SELECT data FROM lux_records WHERE kind='run' AND id=$1",
            [id],
          )
        ).rows[0].data as Run;
        const worker =
          (await pool.query("SELECT state FROM lux_jobs WHERE run_id=$1", [id]))
            .rows[0] || null;
        const sessions = (
          await pool.query(
            "SELECT session_id,closed FROM lux_sessions WHERE run_id=$1",
            [id],
          )
        ).rows;
        const resources = (
          await pool.query(
            "SELECT data->>'state' AS state FROM lux_records WHERE kind='resource' AND data->>'runId'=$1",
            [id],
          )
        ).rows;
        const events = (
          await pool.query(
            "SELECT data->>'message' AS message FROM lux_records WHERE kind='event' AND data->>'runId'=$1",
            [id],
          )
        ).rows.map((row) => row.message as string);
        return {
          run,
          events,
          settled:
            evaluateRunCleanup(run, worker, sessions, resources)
              .cleanupComplete && !run.uncertainWrite,
        };
      };
      // What the app's own cleanup rule says before the migration runs.
      const before = new Map<string, boolean>();
      for (const item of cases) {
        const { run, settled } = await read(ids.get(item.name)!);
        before.set(item.name, settled && !runFinished(run));
      }

      const apply = async () => {
        await pool.query("DELETE FROM lux_migrations WHERE version=$1", [
          MIGRATION,
        ]);
        await migrate(pool);
      };
      await apply();
      const first = new Map<string, Awaited<ReturnType<typeof read>>>();
      const receipt: Record<string, unknown>[] = [];
      for (const item of cases) {
        const after = await read(ids.get(item.name)!);
        first.set(item.name, after);
        const endedNow =
          after.run.completedAt !== undefined &&
          after.run.completedAt !== ended;
        assert.equal(endedNow, item.ends, `${item.name}: ended`);
        assert.equal(
          before.get(item.name),
          item.ends,
          `${item.name}: app cleanup rule`,
        );
        assert.equal(after.run.state, "blocked", `${item.name}: state`);
        assert.equal(
          after.events.filter((message) => message.startsWith("Run ended"))
            .length,
          item.ends ? 1 : 0,
          `${item.name}: event`,
        );
        if (item.ends) {
          assert(runFinished(after.run), `${item.name}: finished`);
          assert.equal(after.run.updatedAt, after.run.completedAt);
        }
        receipt.push({
          case: item.name,
          endedBefore: !!item.run?.completedAt,
          endedByMigration: endedNow,
          completedAt: after.run.completedAt ?? null,
          events: after.events,
        });
      }
      await apply();
      for (const item of cases) {
        const again = await read(ids.get(item.name)!);
        assert.deepEqual(
          again,
          first.get(item.name),
          `${item.name}: second application`,
        );
      }
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/settled-worker-runs.json",
        JSON.stringify({ migration: MIGRATION, cases: receipt }, null, 2),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP DATABASE ${name}`);
      await admin.end();
    }
  },
);
