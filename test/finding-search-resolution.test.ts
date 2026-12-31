// Failures: a finding fixed by a saved-procedure check has no stored
// resolution, so "reviewed" misses it and "actionable" keeps it; a stored
// "fixed" goes stale when the bug is seen again after the check, so the
// filters disagree with the resolution the same response shows; the list reads
// the whole of each related run, or drops a result when it reads less.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Pool } from "pg";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { PostgresStore } from "../src/postgres.ts";
import { listFindingQueue } from "../src/finding-queue.ts";

test(
  "finding search filters use the resolution the results show",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url });
    const schema = `resolution_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    const pool = new Pool({ connectionString: isolated.toString() });
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    });
    const directory = new URL("../migrations/", import.meta.url);
    for (const file of (await readdir(directory))
      .filter((name) => name.endsWith(".sql"))
      .sort())
      await pool.query(await readFile(new URL(file, directory), "utf8"));

    const store = new PostgresStore(`resolution-${randomUUID()}`, pool);
    const project = await store.insert(
      "project",
      projectSchema.parse({
        name: "Resolution test",
        origin: "https://resolution.example.test",
      }),
    );
    const agent = await store.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        projectId: project.id,
        name: "Resolution test",
        task: "Check the page",
      }),
    );
    const runBase = {
      agentId: agent.id,
      snapshot: { project, agent },
      state: "completed" as const,
      phase: "explore" as const,
      verifierSessionIds: [],
      actions: 0,
      deadline: Date.now() + 60_000,
      cleanPasses: 0,
      discoveryVersion: 1,
    };
    const run = await store.insert("run", runBase);
    const bug = (title: string, extra: Record<string, unknown> = {}) =>
      store.insert("finding", {
        runId: run.id,
        projectId: project.id,
        title,
        severity: "medium",
        surface: "/checkout",
        expected: "The page loads",
        basis: "The route is public",
        actual: "The page returns an error",
        steps: "Open checkout",
        evidenceIds: [randomUUID()],
        impact: "Customers cannot place an order.",
        suggestedFix: "Repair the checkout route.",
        assertion: { field: "status", operator: "equals", value: 200 },
        status: "confirmed",
        fingerprint: randomUUID(),
        observedAt: "2026-01-01T00:00:00.000Z",
        ...extra,
      });
    const check = (findingId: string, observedAt: string) =>
      store.insert("run", {
        ...runBase,
        fixCheck: { findingId },
        fixResult: { status: "fixed", evidenceId: randomUUID(), observedAt },
      } as never);

    // Fixed by a saved-procedure check: nothing is stored on the finding.
    const replayed = await bug("Fixed by a saved procedure");
    const replay = await check(replayed.id, "2026-02-01T00:00:00.000Z");
    // Stored as fixed, then seen again after the check.
    const reopened = await bug("Seen again after its fix", {
      resolution: "fixed",
    });
    await check(reopened.id, "2026-02-01T00:00:00.000Z");
    await bug("Seen again", {
      status: "duplicate",
      duplicateOf: reopened.id,
      observedAt: "2026-03-01T00:00:00.000Z",
    });

    const query = store.query.bind(store);
    const runRows: Record<string, unknown>[] = [];
    store.query = async (sql, values) => {
      const result = await query(sql, values);
      if (/^\s*SELECT[\s\S]*kind='run'\s+AND \(id=ANY/.test(sql))
        runRows.push(...result.rows.map((row) => row.data));
      return result;
    };
    const listed = new Map(
      (await listFindingQueue(store)).items.map((item) => [item.id, item]),
    );
    store.query = query;
    // The run that found the bugs has no check, so it decides nothing.
    assert.equal(runRows.length, 2);
    assert(runRows.every((item) => !item.snapshot));
    const fixedAt = "2026-02-01T00:00:00.000Z";
    assert.equal(listed.get(replayed.id)?.fixedAt, fixedAt);
    assert.equal(listed.get(replayed.id)?.fixRunId, replay.id);
    assert.equal(listed.get(reopened.id)?.fixedAt, fixedAt);

    const shown = new Map(
      (await listFindingQueue(store)).items.map((item) => [
        item.id,
        item.resolution,
      ]),
    );
    assert.equal(shown.get(replayed.id), "fixed");
    assert.equal(shown.get(reopened.id), "still_failing");

    const ids = async (raw: Record<string, unknown>) =>
      (await listFindingQueue(store, raw)).items.map((item) => item.id).sort();
    assert.deepEqual(await ids({ feedStatus: "reviewed" }), [replayed.id]);
    assert.deepEqual(await ids({ actionableOnly: true }), [reopened.id]);
    assert.equal(
      (await listFindingQueue(store, { actionableOnly: true })).total,
      1,
    );
  },
);
