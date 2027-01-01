// Failures: picking several repositories shows one of them or all; an open
// count differs from the list it leads to; the unread count ignores the
// filters; findings of a removed project are missing from the count of all.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool } from "pg";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { listFindingQueue } from "../src/finding-queue.ts";
import { PostgresStore } from "../src/postgres.ts";

test(
  "findings of several repositories, with what is open in each",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url });
    const schema = `repositories_${randomUUID().replaceAll("-", "")}`;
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

    const store = new PostgresStore(`repositories-${randomUUID()}`, pool);
    const reader = "reader";
    const seed = async (name: string) => {
      const project = await store.insert(
        "project",
        projectSchema.parse({ name, origin: `https://github.com/${name}` }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({ projectId: project.id, name }),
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
      const add = (title: string, extra: Record<string, unknown> = {}) =>
        store.insert("finding", {
          runId: run.id,
          projectId: project.id,
          title,
          severity: "medium",
          surface: "/checkout",
          expected: "The page loads",
          basis: "The route is public",
          actual: "The page fails",
          steps: "Open the page",
          evidenceIds: [],
          status: "confirmed",
          verification: "Reproduced",
          fingerprint: title,
          ...extra,
        });
      return { id: project.id, add };
    };
    const api = await seed("atlas/api");
    const ios = await seed("atlas/ios");
    const docs = await seed("harbor/docs");
    const now = new Date();
    const later = new Date(now.getTime() + 86_400_000).toISOString();
    await api.add("api open", { severity: "high" });
    await api.add("api read", { readBy: { [reader]: now.toISOString() } });
    await api.add("api closed", { queueState: "invalid" });
    await api.add("api snoozed", { snoozedUntil: later });
    await api.add("api repeat", { status: "duplicate" });
    await ios.add("ios open");
    await docs.add("docs open");

    const read = async (query: object) => {
      const list = await listFindingQueue(store, query, reader);
      return {
        titles: list.items.map(({ title }) => title).sort(),
        total: list.total,
        unread: list.unread,
        all: list.openCount,
        open: Object.fromEntries(
          list.projects.map(({ name, openCount }) => [name, openCount]),
        ),
      };
    };
    const open = { "atlas/api": 2, "atlas/ios": 1, "harbor/docs": 1 };
    assert.deepEqual(await read({}), {
      titles: ["api open", "api read", "docs open", "ios open"],
      total: 4,
      unread: 3,
      all: 4,
      open,
    });
    assert.deepEqual(await read({ projectIds: [api.id, ios.id] }), {
      titles: ["api open", "api read", "ios open"],
      total: 3,
      unread: 2,
      all: 4,
      open,
    });
    // Each count is the length of the list it leads to, whatever else is on.
    for (const [id, count] of [
      [api.id, 2],
      [ios.id, 1],
      [docs.id, 1],
    ] as const)
      assert.equal((await read({ projectIds: [id] })).total, count);
    const high = await read({ projectIds: [api.id, ios.id], severity: "high" });
    assert.deepEqual(high.titles, ["api open"]);
    assert.equal(high.unread, 1);
    assert.deepEqual(high.open, open);
    await assert.rejects(listFindingQueue(store, { projectIds: [] }, reader));

    await pool.query(
      "DELETE FROM lux_records WHERE owner=$1 AND kind='project' AND id=$2",
      [store.owner, docs.id],
    );
    const left = await read({});
    assert.equal(left.total, 4);
    assert.equal(left.all, 4);
    assert.deepEqual(left.open, { "atlas/api": 2, "atlas/ios": 1 });
  },
);
