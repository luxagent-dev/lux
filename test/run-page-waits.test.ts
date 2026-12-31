// Failures: a run's page asks for each part only after the one before it; the
// Discord thread, worker, sessions, cost, bugs or expired notice is lost or
// belongs to another run or account; the run's own thread loses to a bug's
// thread; a missing run opens; the export changes.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";

test(
  "a run's page reads its parts together",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    try {
      const projectId = await f.save("project", { name: "Shop" });
      const run = async (owner = f.workspace, completedAt = new Date()) => {
        const id = await f.save(
          "run",
          {
            state: "completed",
            phase: "explore",
            actions: 1,
            deadline: Date.now(),
            completedAt: completedAt.toISOString(),
            verifierSessionIds: [],
            snapshot: {
              project: { id: projectId, name: "Shop" },
              agent: { id: randomUUID(), name: "A", mcpTools: [] },
            },
          },
          owner,
        );
        return id;
      };
      const bug = (runId: string, title: string, data = {}) =>
        f.save("finding", {
          runId,
          projectId,
          title,
          severity: "high",
          status: "confirmed",
          surface: "https://shop.example.com/",
          expected: "e",
          actual: "a",
          basis: "b",
          steps: "s",
          evidenceIds: [],
          fingerprint: "f".repeat(64),
          ...data,
        });
      const id = await run(),
        other = await run(),
        old = await run(f.workspace, new Date(Date.now() - 40 * 86400000));
      const found = await bug(id, "Cart fails");
      await bug(other, "Other run");
      for (const [runId, session, state] of [
        [id, "session-mine", "retired"],
        [other, "session-other", "active"],
      ] as const) {
        await f.pool.query(
          "INSERT INTO lux_sessions(session_id,run_id,owner) VALUES($1,$2,$3)",
          [session, runId, f.workspace],
        );
        await f.pool.query(
          "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,state,expires_at) VALUES($1,$2,$3,'box',$4,$5,now()+interval '1 hour')",
          [runId, f.workspace, randomUUID(), randomUUID(), state],
        );
      }
      const webhook = randomUUID(),
        guild = "1".repeat(18);
      await f.pool.query(
        "INSERT INTO lux_webhooks(id,owner,kind,target_box,discord_guild_id) VALUES($1,$2,'discord','target',$3)",
        [webhook, f.workspace, guild],
      );
      const link = (thread: string) =>
        `https://discord.com/channels/${guild}/${thread}`;
      const page = async (runId: string) =>
        (await f.open(`/runs/${runId}`)).json();
      assert.equal((await page(id)).threadUrl, null);
      await f.pool.query(
        "INSERT INTO lux_discord_finding_threads(webhook_id,finding_id,owner,run_id,root_id,thread_id) VALUES($1,$2,$3,$4,'root',$5)",
        [webhook, found, f.workspace, id, "2".repeat(18)],
      );
      assert.equal((await page(id)).threadUrl, link("2".repeat(18)));
      assert.equal((await page(other)).threadUrl, null);
      await f.pool.query(
        "INSERT INTO lux_discord_run_threads(run_id,owner,webhook_id,thread_id) VALUES($1,$2,$3,$4)",
        [id, f.workspace, webhook, "3".repeat(18)],
      );

      const read = await f.waits(t, `/runs/${id}`);
      const shown = await read.result.json();
      assert.equal(shown.threadUrl, link("3".repeat(18)));
      assert.equal(shown.sessionsStarted, 1);
      assert.equal(shown.worker.state, "retired");
      assert.equal(shown.diagnostics.sessions.total, 1);
      assert.deepEqual(
        shown.findings.map((item: { title: string }) => item.title),
        ["Cart fails"],
      );
      assert.equal(shown.evidenceExpired, false);
      assert(shown.revision && shown.cost);
      assert.equal((await page(old)).evidenceExpired, true);
      assert.equal((await page(other)).worker.state, "active");
      assert(read.waits <= 10, `${read.waits} waits`);

      const revision = await (await f.open(`/runs/${id}/revision`)).json();
      assert.deepEqual(Object.keys(revision).sort(), ["revision", "state"]);
      assert.equal(revision.revision, shown.revision);

      const saved = await (await f.open(`/runs/${id}/export`)).json();
      assert.equal(saved.worker.state, "retired");
      assert.equal(saved.sessionsStarted, 1);
      assert.equal(saved.findings.length, 1);
      assert.deepEqual(saved.evidence, []);
      const theirs = await run(person());
      for (const missing of [randomUUID(), theirs])
        for (const path of [`/runs/${missing}`, `/runs/${missing}/export`])
          await assert.rejects(f.open(path), { status: 404 }, path);
    } finally {
      t.mock.restoreAll();
      await f.close();
    }
  },
);
