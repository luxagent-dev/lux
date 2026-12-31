// Failures: a bug's page, report or reproduction reads the bug twice; a bug that
// is missing, or belongs to another workspace, opens or gives a different error;
// a person outside the queue sees it; a person invited to a queue cannot.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";

test("a bug's pages read the bug once", { timeout: 120000 }, async (t) => {
  const f = await pageFixture();
  try {
    const bug = async (owner: string, title: string) => {
      const projectId = await f.save("project", { name: "Shop" }, owner);
      const runId = await f.save(
        "run",
        {
          state: "completed",
          completedAt: new Date().toISOString(),
          snapshot: { project: { id: projectId }, agent: {} },
        },
        owner,
      );
      return f.save(
        "finding",
        {
          runId,
          projectId,
          title,
          severity: "high",
          status: "confirmed",
          surface: "https://shop.example.com/",
          expected: "Works",
          actual: "Fails",
          basis: "The page says so",
          steps: "Open the cart",
          evidenceIds: [],
          fingerprint: "f".repeat(64),
        },
        owner,
      );
    };
    const id = await bug(f.workspace, "Cart fails");
    const pages = ["queue", "report", "reproduction"];
    for (const page of pages) {
      const read = await f.waits(t, `/findings/${id}/${page}`);
      assert.equal(read.result.status, 200, page);
      assert.match(await read.result.text(), /Cart fails/, page);
      assert.equal(
        read.statements.filter(
          (sql) =>
            sql ===
            "SELECT data FROM lux_records WHERE owner=$1 AND kind=$2 AND id=$3",
        ).length,
        1,
        page,
      );
    }
    const host = person(),
      guest = person(),
      stranger = person();
    const shared = await bug(host, "Shared bug");
    await f.pool.query(
      "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,'a@lux.test','member')",
      [host, guest.slice("clerk:".length)],
    );
    for (const page of [...pages, "recording", "activity"]) {
      for (const missing of [randomUUID(), shared])
        await assert.rejects(
          f.open(`/findings/${missing}/${page}`),
          { status: 404, message: "finding not found." },
          page,
        );
      await assert.rejects(
        f.open(`/findings/${shared}/${page}`, {
          actor: stranger,
          owner: stranger,
        }),
        { status: 404, message: "Finding not found." },
        page,
      );
      if (page !== "recording")
        for (const actor of [host, guest])
          assert.equal(
            (
              await f.open(`/findings/${shared}/${page}`, {
                actor,
                owner: actor,
              })
            ).status,
            200,
            page,
          );
    }
  } finally {
    t.mock.restoreAll();
    await f.close();
  }
});
