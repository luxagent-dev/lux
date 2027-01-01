// Failures: a project's fix settings wait for one read after another, and for one
// repository after another; a published fix isn't marked, or one from another
// repository with the same number is; an expired review loses its result; a
// missing project shows empty settings.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture } from "./page-fixture.ts";

test("fix settings read every repository together", async (t) => {
  const f = await pageFixture();
  try {
    const projectId = await f.save("project", { name: "Shop" });
    let pulls = 0;
    const fix = async (
      repository: string,
      number: number,
      published: boolean,
    ) => {
      const findingId = await f.save("finding", {
        projectId,
        runId: await f.save("run", { state: "completed" }),
        status: "confirmed",
        severity: "high",
      });
      const id = await f.save("run", {
        projectId,
        state: "completed",
        snapshot: { project: { id: projectId }, agent: { maxMinutes: 10 } },
        repair: { findingId, repository, revision: 1 },
        repairResult: { number, commit: "a".repeat(40) },
        mergeVerification: "started",
      });
      if (published)
        await f.store.recordPublication(await f.store.get("run", id), ++pulls);
      return id;
    };
    const shown: string[] = [];
    for (const [index, repository] of [
      "acme/shop",
      "acme/tools",
      "acme/site",
      "acme/docs",
    ].entries()) {
      shown.push(await fix(repository, 7 + index, true));
      // The same number is published in the repository before.
      if (index) await fix(repository, 6 + index, false);
    }
    const path = `/projects/${projectId}/repairs`;
    const { result, waits } = await f.waits(t, path);
    const { attempts } = await result.json();
    assert.equal(attempts.length, 7);
    for (const one of attempts)
      assert.equal(one.published ?? false, shown.includes(one.id), one.id);
    assert.equal(
      attempts.filter(
        (one: { mergeVerification?: string }) => one.mergeVerification,
      ).length,
      4,
    );
    await assert.rejects(f.open(`/projects/${randomUUID()}/repairs`), {
      status: 404,
    });
    assert(waits <= 7, `The fix settings waited ${waits} times.`);
  } finally {
    await f.close();
  }
});
