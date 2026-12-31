import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Pool } from "pg";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { PostgresStore } from "../src/postgres.ts";
import { markFindingRead } from "../src/finding-reading.ts";
import {
  findingQueueActivity,
  listFindingQueue,
  updateFindingQueue,
} from "../src/finding-queue.ts";

test(
  "PostgreSQL queue filters duplicates and requires reasons to close and reopen",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url });
    const schema = `queue_${randomUUID().replaceAll("-", "")}`;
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

    const store = new PostgresStore(`queue-${randomUUID()}`, pool);
    const project = await store.insert(
      "project",
      projectSchema.parse({
        name: "Queue test",
        origin: "https://queue.example.test",
      }),
    );
    const agent = await store.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        projectId: project.id,
        name: "Queue test",
        task: "Check the page",
      }),
    );
    const run = await store.insert("run", {
      agentId: agent.id,
      snapshot: { project, agent },
      state: "completed",
      phase: "explore",
      verifierSessionIds: [],
      actions: 0,
      deadline: Date.now() + 60_000,
      cleanPasses: 0,
      discoveryVersion: 1,
    });
    const root = await store.insert("finding", {
      runId: run.id,
      projectId: project.id,
      title: "The checkout page fails",
      severity: "medium",
      surface: "/checkout",
      expected: "The page loads",
      basis: "The route is public",
      actual: "The page returns an error",
      steps: "Open checkout",
      evidenceIds: [],
      assertion: { field: "status", operator: "equals", value: 200 },
      status: "confirmed",
      fingerprint: randomUUID(),
    });
    await store.insert("finding", {
      runId: run.id,
      projectId: project.id,
      title: "Checkout page error repeated",
      severity: "medium",
      surface: "/checkout",
      expected: "The page loads",
      basis: "The route is public",
      actual: "The page returns an error again",
      steps: "Open checkout",
      evidenceIds: [],
      assertion: { field: "status", operator: "equals", value: 200 },
      status: "duplicate",
      fingerprint: randomUUID(),
      duplicateOf: root.id,
    });

    const queue = await listFindingQueue(store);
    assert.equal(queue.total, 1);
    assert.equal(queue.items[0]?.id, root.id);
    assert.equal(queue.items[0]?.observationCount, 2);
    // Opening a finding marks it read and leaves the list in its order.
    const later = await store.insert("finding", {
      ...root,
      title: "The cart page fails",
      fingerprint: randomUUID(),
    });
    const order = async () =>
      (await listFindingQueue(store, {}, "reader")).items.map(({ id }) => id);
    assert.deepEqual(await order(), [later.id, root.id]);
    await markFindingRead(store, root.id, "reader");
    assert.deepEqual(await order(), [later.id, root.id]);
    await store.update("finding", later.id, { status: "duplicate" });
    const emptyPage = await listFindingQueue(store, { page: 2, pageSize: 1 });
    assert.equal(emptyPage.total, 1);
    assert.equal(emptyPage.items.length, 0);
    assert.equal(
      (await listFindingQueue(store, { actionableOnly: true })).total,
      0,
    );
    const suggestion = {
      ...root,
      impact: "Customers cannot place an order.",
      suggestedFix: "Repair the checkout route so the page loads.",
      evidenceIds: [randomUUID()],
    };
    await store.update("finding", root.id, suggestion);
    assert.equal(
      (await listFindingQueue(store, { actionableOnly: true })).total,
      1,
    );
    await store.update("finding", root.id, { status: "rejected" });
    assert.equal(
      (await listFindingQueue(store, { actionableOnly: true })).total,
      0,
    );
    await store.update("finding", root.id, { status: "confirmed" });
    await assert.rejects(
      updateFindingQueue(store, root.id, "owner", { state: "invalid" }),
      /reason/i,
    );
    await updateFindingQueue(store, root.id, "owner", {
      state: "invalid",
      reason: "The expected behavior is outside the supported contract.",
    });
    await assert.rejects(
      updateFindingQueue(store, root.id, "owner", { state: "triage" }),
      /reason/i,
    );
    await updateFindingQueue(store, root.id, "owner", {
      state: "triage",
      reason: "New evidence confirms this bug.",
    });
    const activity = await findingQueueActivity(store, root.id);
    const stateChanges = activity.filter((item) => item.kind === "state");
    assert.deepEqual(
      stateChanges.map((item) => item.toValue),
      ["triage", "invalid"],
    );
    assert.deepEqual(
      stateChanges.map((item) => item.fromValue),
      ["invalid", "triage"],
    );
    assert(
      !activity.some((item) => item.kind === "closeReason"),
      "The state change already records the closing reason.",
    );
    assert.deepEqual(
      stateChanges.map((item) => item.reason),
      [
        "New evidence confirms this bug.",
        "The expected behavior is outside the supported contract.",
      ],
    );
  },
);

test("repair progress keeps draft work separate from deployment and verification", async () => {
  const { repairProgress } = await import("../src/finding-repair-progress.ts");
  const attempt = {
    id: "one",
    state: "running" as const,
    publishing: false,
    commit: null,
    recorded: true,
    verification: null,
    pull: null,
    head: null,
  };
  assert.equal(
    repairProgress({ ...attempt, state: "queued" }, undefined),
    "queued",
  );
  assert.equal(repairProgress(attempt, undefined), "drafting");
  assert.equal(
    repairProgress({ ...attempt, state: "failed" }, undefined),
    "failed",
  );
  assert.equal(
    repairProgress({ ...attempt, publishing: true }, undefined),
    "publishing",
  );
  const published = { ...attempt, state: "completed" as const, commit: "a" };
  assert.equal(repairProgress(published, undefined), "review");
  // Without a review record there is nothing to review in Lux.
  assert.equal(
    repairProgress({ ...published, recorded: false }, undefined),
    undefined,
  );
  assert.equal(
    repairProgress({ ...published, head: "b" }, undefined),
    "changed",
  );
  assert.equal(
    repairProgress({ ...published, pull: "closed" }, undefined),
    "closed",
  );
  const merged = { ...published, pull: "merged" as const };
  const request = {
    requestedAt: "now",
    requestedBy: "lux",
    mergedRevision: "a",
  };
  assert.equal(repairProgress(merged, undefined), "merged");
  assert.equal(repairProgress(merged, request), "deployment");
  assert.equal(
    repairProgress(merged, { ...request, autoCheckedAt: "now" }),
    "verifying",
  );
  assert.equal(
    repairProgress(merged, { ...request, checkUnavailable: true }),
    "unverified",
  );
  assert.equal(
    repairProgress(merged, { ...request, outcome: "still_broken" }),
    "still_broken",
  );
  assert.equal(
    repairProgress(merged, { ...request, outcome: "passed" }),
    undefined,
  );
});
