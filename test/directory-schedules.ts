import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { withAutomationDispatch } from "../src/automation-grants.ts";
import { dispatch, dueSchedules } from "../src/dispatch.ts";
import { enqueueScheduled } from "../src/hosted-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { noHostedWorkers } from "../src/worker-host.ts";
import type { nativeIdentityFixture } from "./enterprise-identity.ts";

export async function directorySchedules(
  directory: ReturnType<typeof nativeIdentityFixture>["state"],
) {
  const personal = new PostgresStore("clerk:user_batch");
  const owners = Array.from({ length: 20 }, () => `workspace:${randomUUID()}`);
  const due = Date.now() - 1000;
  for (const [index, owner] of owners.entries()) {
    const id = randomUUID(),
      automationId = randomUUID();
    await personal.query(
      "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Offline',$2)",
      [owner, personal.owner],
    );
    await personal.query(
      "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES(gen_random_uuid(),$1,$2,'admin')",
      [owner, personal.owner],
    );
    await personal.query(
      "INSERT INTO lux_workspace_sso(owner,organization_id,connection_id,revision,required_since) VALUES($1,$2,$3,gen_random_uuid(),now())",
      [owner, `org_fixture${index}`, `ent_fixture${index}`],
    );
    await personal.query(
      "INSERT INTO lux_workspace_directory(owner,enabled,roles,revision) VALUES($1,true,$2,gen_random_uuid())",
      [owner, { "org:admin": "admin" }],
    );
    await personal.query(
      "INSERT INTO lux_workspace_service_accounts(id,owner,name,role,created_by) VALUES($1,$2,'Checks','operator',$3)",
      [automationId, owner, personal.owner],
    );
    await personal.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'agent',$2,$3)",
      [
        owner,
        id,
        {
          id,
          automationId,
          cronExpression: "0 * * * *",
          nextRunAt: due,
          scheduledRuns: 2,
        },
      ],
    );
    await personal.query(
      "INSERT INTO lux_automation_grants(owner,agent_id,service_account_id,actor) VALUES($1,$2,$3,$4)",
      [owner, id, automationId, personal.owner],
    );
  }
  const schedules = async () =>
    (
      await personal.query(
        "SELECT owner,data FROM lux_records WHERE owner=ANY($1) ORDER BY sequence",
        [owners],
      )
    ).rows;
  const original = await schedules();
  assert.equal(original.length, 20);
  try {
    // Replay the serial schedule loop with only per-company failure tracking.
    directory.membershipFailureAfter = 0;
    directory.waitForMembership = () => delay(30);
    const before = directory.clerkRequests;
    await withAutomationDispatch(async () => {
      for (const row of await dueSchedules(0))
        await assert.rejects(
          enqueueScheduled(new PostgresStore(row.owner), row.id),
          { status: 503 },
        );
    });
    assert.equal(directory.clerkRequests - before, 20);

    // An expired personal request is handled only if dispatch reaches waiting
    // starts within ten seconds. No worker or provider is needed to end it.
    for (const hang of [false, true]) {
      const id = randomUUID();
      await personal.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'agent',$2,$3)",
        [personal.owner, id, { id }],
      );
      await personal.query(
        `INSERT INTO lux_run_admissions(id,owner,agent_id,request,authority,agent_revision,reason,requested_at)
         VALUES(gen_random_uuid(),$1,$2,'{}','{}','legacy','{"kind":"hosted_capacity"}',now()-interval '1 year')`,
        [personal.owner, id],
      );
      directory.waitForMembership = hang
        ? () => new Promise<void>(() => {})
        : () => delay(300);
      const start = directory.clerkRequests;
      await dispatch(noHostedWorkers);
      assert.equal(directory.clerkRequests - start, 3);
      assert.deepEqual(await schedules(), original);
      assert.match(
        (await personal.get("agent", id)).queuedStartError!,
        /expired/,
      );
      await personal.query("DELETE FROM lux_records WHERE owner=$1 AND id=$2", [
        personal.owner,
        id,
      ]);
    }

    // Two full batches must not always spend the budget on the same prefix.
    await personal.query(
      "INSERT INTO lux_records(owner,kind,id,data) SELECT owner,kind,gen_random_uuid(),data FROM lux_records WHERE owner=ANY($1)",
      [owners],
    );
    const first = new Set<string>();
    for (let tick = 0; tick < 40; tick++)
      first.add((await dueSchedules(tick))[0]!.id);
    assert.equal(first.size, 40);
  } finally {
    directory.waitForMembership = undefined;
    directory.membershipFailureAfter = undefined;
    await personal.query("DELETE FROM lux_records WHERE owner=ANY($1)", [
      owners,
    ]);
  }
}
