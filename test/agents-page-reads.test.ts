// Failures: the Agents page asks for the ends of the list only after everything
// else; the first or last agent can still move past the end; an archived agent
// can move or counts as an end; another account's agents count; the ends are
// wrong on a later page or in the short list; run results or project names are
// lost; an empty list fails.
import test from "node:test";
import assert from "node:assert/strict";
import { pageFixture, person } from "./page-fixture.ts";
import { workspaceHistory } from "../src/workspace-history.ts";
import { PostgresStore } from "../src/postgres.ts";
import { queryWaits } from "./query-waits.ts";

test(
  "the Agents page reads the ends of the list with the rest",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    try {
      const projectId = await f.save("project", {
        name: "Shop",
        origin: "https://shop.example.com",
      });
      const agent = (name: string, data: object, owner = f.workspace) =>
        f.save("agent", { projectId, name, task: "Test", ...data }, owner);
      await agent("Archived", { listOrder: -5, archivedAt: "2026-12-01" });
      const second = await agent("Second", { listOrder: 2 });
      const first = await agent("First", { listOrder: 1 });
      const last = await agent("Last", { listOrder: 3 });
      await agent("Other", { listOrder: -9 }, person());
      await agent("Archived last", { listOrder: 9, archivedAt: "2026-12-01" });
      await f.save("run", {
        agentId: first,
        state: "completed",
        completedAt: new Date().toISOString(),
        snapshot: { project: { id: projectId }, agent: { id: first } },
      });
      const list = (input: object, options?: { includeRelated?: boolean }) =>
        workspaceHistory(
          f.store,
          { kind: "agent", pageSize: 20, ...input },
          options,
        );
      const moves = (items: Record<string, unknown>[]) =>
        Object.fromEntries(
          items.map((item) => [item.name, [item.canMoveUp, item.canMoveDown]]),
        );
      const expected = {
        Archived: [false, false],
        First: [false, true],
        Second: [true, true],
        Last: [true, false],
        "Archived last": [false, false],
      };
      await Promise.all(Array.from({ length: 5 }, () => list({})));
      const read = await queryWaits(t, () => list({}));
      const items = read.result.items;
      assert.deepEqual(moves(items), expected);
      assert.equal(read.waits, 2);
      const shown = items.find((item) => item.id === first)!;
      assert.equal(shown.projectName, "Shop");
      assert.equal(shown.projectOrigin, "https://shop.example.com");
      assert.equal((shown.recentRuns as unknown[]).length, 1);
      assert.equal((shown.latestRun as { agentId: string }).agentId, first);
      assert.deepEqual(items.find((item) => item.id === last)!.recentRuns, []);

      const short = await queryWaits(t, () =>
        list({}, { includeRelated: false }),
      );
      assert.deepEqual(moves(short.result.items), expected);
      assert(!("recentRuns" in short.result.items[0]!));
      const one = await list({ search: "Second" });
      assert.deepEqual(
        one.items.map((item) => item.id),
        [second],
      );
      assert.deepEqual(moves(one.items), { Second: [true, true] });
      const empty = new PostgresStore(person(), f.pool);
      assert.deepEqual(
        (await workspaceHistory(empty, { kind: "agent", pageSize: 20 })).items,
        [],
      );
      const page = await (await f.open("/agents")).json();
      assert.equal(page.length, 5);
    } finally {
      t.mock.restoreAll();
      await f.close();
    }
  },
);
