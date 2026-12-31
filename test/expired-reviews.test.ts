// Failures: a missing review record alone counts as expired; evidence that is
// still kept, or a run whose data someone deleted, counts as expired; another
// workspace's fix does; the link shows without GitHub confirming the pull
// request Lux published; an expired fix stays "Ready for review"; a merged or
// closed one, which waits for no review, counts as an expired review.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { listReviews, searchReviews } from "../src/reviews.ts";
import { repairStatus } from "../src/repair.ts";
import {
  findingRepairs,
  repairProgress,
} from "../src/finding-repair-progress.ts";

test("a review expires only when its evidence did", async () => {
  const db = await performanceDatabase();
  process.env.DATABASE_URL = db.url;
  const pool = database();
  try {
    const owner = "clerk:user_" + randomUUID();
    const store = new PostgresStore(owner, pool);
    const days = (count: number) =>
      new Date(Date.now() - count * 86400000).toISOString();
    const save = async (
      kind: string,
      data: Record<string, unknown>,
      as = owner,
    ) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [as, kind, id, { id, ...data }],
      );
      return id;
    };
    let number = 0;
    const fix = async (found: number, fixed: number, as = owner) => {
      number++;
      const project = await save(
        "project",
        { name: "Shop", createdAt: days(90) },
        as,
      );
      const run = async (age: number, more = {}) =>
        save(
          "run",
          {
            state: "completed",
            createdAt: days(age),
            completedAt: days(age),
            snapshot: { project: { id: project }, agent: { maxMinutes: 5 } },
            ...more,
          },
          as,
        );
      const source = await run(found);
      const finding = await save(
        "finding",
        { projectId: project, runId: source, status: "confirmed" },
        as,
      );
      const branch = "lux/fix-" + finding;
      const id = await run(fixed, {
        repair: {
          findingId: finding,
          repository: "Owner/Shop",
          branch,
          revision: 1,
        },
        repairResult: {
          number,
          url: `https://github.com/Owner/Shop/pull/${number}`,
          commit: "a".repeat(40),
          state: "draft",
        },
      });
      return { number, project, source, finding, branch, id };
    };
    type Fix = Awaited<ReturnType<typeof fix>>;
    const input = (value: Fix) => ({
      installationId: 42,
      repository: "owner/shop",
      number: value.number,
    });
    const search = (value: Fix, ref = value.branch, pull = {}) =>
      listReviews(
        async (path: string) => {
          if (path.includes("/pulls?")) return [];
          if (path.includes("/pulls/"))
            return {
              number: value.number,
              id: 700 + value.number,
              title: "Fix",
              state: "open",
              created_at: days(1),
              html_url: `https://github.com/owner/shop/pull/${value.number}`,
              head: { sha: "a".repeat(40), ref },
              base: { ref: "main", repo: { full_name: "owner/shop" } },
              user: { login: "lux" },
              ...pull,
            };
          return { full_name: "owner/shop", default_branch: "main" };
        },
        input(value),
        store,
      );
    const refused = {
      message: "This pull request is not in this review queue.",
    };
    const attempt = async (value: Fix) =>
      (await repairStatus(store, value.project)).attempts[0]!;

    // Both the fix and the run that found the bug can expire first.
    for (const value of [await fix(60, 40), await fix(40, 5)]) {
      const { url } = (await search(value)).expired!;
      assert.equal(url, `https://github.com/owner/shop/pull/${value.number}`);
      assert.equal((await attempt(value)).reviewExpired, true);
      // GitHub shows some other pull request, so there is no link.
      assert.deepEqual((await search(value, "main-copy")).expired, {
        id: String(value.number),
      });
      // This person has no GitHub access.
      assert.deepEqual(
        (await searchReviews(store, input(value) as any)).expired,
        {
          id: String(value.number),
        },
      );
      const progress = (
        await findingRepairs(store, [{ id: value.finding }] as any)
      ).get(value.finding);
      assert.equal(repairProgress(progress, undefined), undefined);
    }

    // GitHub says it was merged or closed, on the branch Lux published.
    const settled = await fix(60, 40);
    for (const merged of [true, false]) {
      const answer = await search(settled, settled.branch, {
        state: "closed",
        merged,
      });
      assert.equal(answer.expired, undefined);
      assert.deepEqual(answer.closed, {
        id: String(settled.number),
        merged,
        findingId: settled.finding,
      });
    }
    const other = await search(settled, "main-copy", {
      state: "closed",
      merged: true,
    });
    assert.equal(other.closed, undefined);
    assert.deepEqual(other.expired, { id: String(settled.number) });
    // Lux saved the merge, so nobody needs GitHub to know.
    await pool.query(
      `UPDATE lux_records SET data=data||'{"mergeVerification":"started"}' WHERE owner=$1 AND id=$2`,
      [owner, settled.id],
    );
    const merged = await attempt(settled);
    assert.equal(merged.reviewExpired, undefined);
    assert.equal(merged.mergeVerification, "started");
    await assert.rejects(
      searchReviews(store, input(settled) as any),
      (error: Error) => !/expired/i.test(error.message),
    );

    const unproven = async (value: Fix) => {
      await assert.rejects(search(value), refused);
      await assert.rejects(
        searchReviews(store, input(value) as any),
        (error: Error) => !/expired/i.test(error.message),
      );
      if (value.project)
        assert.equal((await attempt(value)).reviewExpired, undefined);
    };
    // The record is missing, but nothing says it expired.
    await unproven(await fix(9, 5));
    const kept = await fix(60, 40);
    for (const runId of [kept.source, kept.id])
      await save("evidence", { runId });
    await unproven(kept);
    const longer = await fix(60, 40);
    await pool.query(
      "INSERT INTO lux_evidence_retention(owner,days) VALUES($1,180)",
      [owner],
    );
    await unproven(longer);
    await pool.query("DELETE FROM lux_evidence_retention");

    const foreign = await fix(60, 40, "clerk:user_" + randomUUID());
    await assert.rejects(search(foreign), refused);

    // Someone deleted the data. That isn't an expiry.
    const company = "workspace:" + randomUUID();
    await pool.query(
      "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Fieldwork','clerk:user_admin')",
      [company],
    );
    const deleted = await fix(60, 40, company);
    const companyStore = new PostgresStore(company, pool);
    const status = async () =>
      (await repairStatus(companyStore, deleted.project)).attempts[0]!
        .reviewExpired;
    assert.equal(await status(), true);
    await pool.query(
      "INSERT INTO lux_run_data_deletions(id,owner,run_id,requested_by,state) VALUES(gen_random_uuid(),$1,$2,'clerk:user_admin','complete')",
      [company, deleted.id],
    );
    assert.equal(await status(), undefined);
  } finally {
    await pool.end();
    await db.close();
  }
});
