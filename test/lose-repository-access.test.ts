// Failures: removing Lux from GitHub works through a customer's repositories one
// at a time and reads their runs again for each; a project, schedule or run
// keeps going; a run or schedule for another project stops; another customer's
// projects are missed; a second delivery changes the reason; a customer with
// many repositories is locked for the whole time.
import test from "node:test";
import assert from "node:assert/strict";
import { pageFixture, person } from "./page-fixture.ts";
import { queryWaits } from "./query-waits.ts";
import { receiveGithubWebhook } from "../src/github-deployments.ts";
import { loseRepositoryAccess } from "../src/private-repositories.ts";
import { PostgresStore } from "../src/postgres.ts";

const COUNT = 60;

test(
  "losing GitHub access stops every project of a customer together",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    try {
      const [ann, bob] = [person(), person()];
      let repository = 0;
      const add = async (owner: string, installation: number) => {
        const project = await f.save(
          "project",
          {
            name: "Code",
            origin: "https://github.com/acme/code",
            privateRepository: {},
          },
          owner,
        );
        await f.pool.query(
          `INSERT INTO lux_private_repositories(owner,project_id,installation_id,repository_id,repository_owner_id,repository_name,added_by)
           VALUES($1,$2,$3,$4,100,'acme/code',$1)`,
          [owner, project, installation, ++repository],
        );
        const agent = await f.save(
          "agent",
          {
            projectId: project,
            name: "Reader",
            intervalMinutes: 60,
            nextRunAt: 1,
          },
          owner,
        );
        return { owner, project, agent };
      };
      const run = (item: { owner: string; project: string; agent: string }) =>
        f.save(
          "run",
          {
            agentId: item.agent,
            state: "running",
            phase: "explore",
            execution: "openai_hosted",
            deadline: Date.now() + 600000,
            snapshot: {
              project: { id: item.project },
              agent: {
                id: item.agent,
                mode: "vanilla",
                execution: "openai_hosted",
              },
            },
          },
          item.owner,
        );
      const lost = [];
      for (let i = 0; i < COUNT; i++) lost.push(await add(ann, 12));
      lost.push(await add(bob, 12));
      const kept = await add(ann, 13);
      const idle = await add(ann, 12);
      await f.pool.query(
        "UPDATE lux_records SET data=data-'intervalMinutes'-'nextRunAt' WHERE id=$1",
        [idle.agent],
      );
      lost.push(idle);
      const stopped = [
        await run(lost[0]!),
        await run(lost[COUNT - 1]!),
        await run(lost[COUNT]!),
      ];
      const working = await run(kept);
      const read = async (id: string) =>
        (await f.pool.query("SELECT data FROM lux_records WHERE id=$1", [id]))
          .rows[0].data;

      const { statements } = await queryWaits(
        t,
        () =>
          receiveGithubWebhook(
            new PostgresStore("__github__", f.pool),
            "installation",
            { action: "deleted", installation: { id: 12 } },
          ),
        0,
      );
      const count = (text: string) =>
        statements.filter((sql) => sql.includes(text)).length;
      // Two groups for Ann and one for Bob.
      assert(count("pg_advisory_xact_lock") <= 4, "too many transactions");
      assert(count("data->>'state'=ANY") <= 3, "runs were read again");
      assert(count("kind='agent'") <= 3, "agents were read again");

      for (const { project, agent } of lost) {
        assert((await read(project)).privateRepository.lost);
        const saved = await read(agent);
        assert(!saved.intervalMinutes && !saved.nextRunAt);
        assert.equal(!!saved.scheduleDisabledReason, agent !== idle.agent);
      }
      for (const id of stopped)
        assert.equal((await read(id)).state, "stopping");
      assert.equal((await read(working)).state, "running");
      assert.equal((await read(kept.agent)).intervalMinutes, 60);
      assert.equal(
        (await read(kept.project)).privateRepository.lost,
        undefined,
      );

      // It was lost already, so a later reason doesn't replace the first.
      const before = await read(lost[0]!.project);
      await loseRepositoryAccess(
        new PostgresStore(ann, f.pool),
        lost[0]!.project,
        "Another reason",
      );
      assert.deepEqual(await read(lost[0]!.project), before);
      await loseRepositoryAccess(
        new PostgresStore(ann, f.pool),
        kept.project,
        "It moved",
      );
      assert.equal(
        (await read(kept.project)).privateRepository.lost,
        "It moved",
      );
      assert.equal((await read(working)).state, "stopping");
    } finally {
      t.mock.restoreAll();
      await f.close();
    }
  },
);
