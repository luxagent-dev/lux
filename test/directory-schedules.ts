import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { withAutomationDispatch } from "../src/automation-grants.ts";
import { dispatch, dueSchedules } from "../src/dispatch.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { enqueueScheduled } from "../src/hosted-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";
import { noHostedWorkers } from "../src/worker-host.ts";
import type { nativeIdentityFixture } from "./enterprise-identity.ts";

export async function directorySchedules(
  user: string,
  directory: ReturnType<typeof nativeIdentityFixture>["state"],
) {
  const personal = new PostgresStore(`clerk:${user}`);
  const owners = Array.from({ length: 20 }, () => `workspace:${randomUUID()}`);
  const due = Date.now() - 1000;
  for (const [index, owner] of owners.entries()) {
    const store = new PostgresStore(owner);
    const automationId = randomUUID();
    await personal.query(
      "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Offline','clerk:user_batch')",
      [owner],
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
    const project = await store.insert(
      "project",
      projectSchema.parse({ origin: "https://directory.example.test" }),
    );
    const { id } = await store.insert("agent", {
      ...agentSchema.parse({
        projectId: project.id,
        cronExpression: "0 * * * *",
        scheduleWindow: { maxRunsPerMonth: 2 },
        execution: "local_worker",
        maxCostCents: 100,
      }),
      nextRunAt: due,
      scheduledMonth: new Date().toISOString().slice(0, 7),
      scheduledRuns: 2,
    });
    // Offline setup has no signed-in administrator, so it selects the account
    // in the stored record. The grant below is what the schedule checks.
    await store.query(
      "UPDATE lux_records SET data=data||jsonb_build_object('automationId',$3::text) WHERE owner=$1 AND kind='agent' AND id=$2",
      [owner, id, automationId],
    );
    await store.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [owner, seal("offline", `${owner}:openai`)],
    );
    await personal.query(
      "INSERT INTO lux_automation_grants(owner,agent_id,service_account_id,actor) VALUES($1,$2,$3,$4)",
      [owner, id, automationId, personal.owner],
    );
  }
  const schedules = async () =>
    (
      await personal.query(
        "SELECT owner,data FROM lux_records WHERE owner=ANY($1) AND kind='agent' ORDER BY sequence",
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
    const dispatchWithWaitingStart = async (host = noHostedWorkers) => {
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
      await dispatch(host);
      assert.match(
        (await personal.get("agent", id)).queuedStartError!,
        /expired/,
      );
      await personal.query("DELETE FROM lux_records WHERE owner=$1 AND id=$2", [
        personal.owner,
        id,
      ]);
    };
    for (const hang of [false, true]) {
      directory.waitForMembership = hang
        ? () => new Promise<void>(() => {})
        : () => delay(300);
      const start = directory.clerkRequests;
      await dispatchWithWaitingStart();
      assert.equal(directory.clerkRequests - start, 3);
      assert.deepEqual(await schedules(), original);
    }

    // Two full batches must not always spend the budget on the same prefix.
    await personal.query(
      "INSERT INTO lux_records(owner,kind,id,data) SELECT owner,kind,gen_random_uuid(),data FROM lux_records WHERE owner=ANY($1) AND kind='agent'",
      [owners],
    );
    const first = new Set<string>();
    for (let tick = 0; tick < 40; tick++)
      first.add((await dueSchedules(tick))[0]!.id);
    assert.equal(first.size, 40);
    await personal.query(
      "DELETE FROM lux_records WHERE owner=ANY($1) AND kind='agent' AND id<>(data->>'id')::uuid",
      [owners],
    );

    // Successful lookups are still required after recovery. All twenty
    // schedules have spent their monthly allowance, so none can start.
    directory.waitForMembership = undefined;
    directory.membershipFailureAfter = undefined;
    const recovered = directory.clerkRequests;
    await dispatch(noHostedWorkers);
    assert.equal(directory.clerkRequests - recovered, 40);
    const advanced = await schedules();
    assert.equal(advanced.length, 20);
    for (const { data } of advanced) {
      assert.equal(data.scheduledRuns, 2);
      assert.equal(data.cronExpression, "0 * * * *");
      assert.ok(
        new Date(data.nextRunAt).toISOString().slice(0, 7) >
          data.scheduledMonth,
      );
    }

    // Give each company one run. Use synthetic workers so all twenty can
    // start without changing the five-run hosted limit or using real compute.
    for (const { owner, data } of advanced) {
      await new PostgresStore(owner).update("agent", data.id, {
        scheduledRuns: 1,
        nextRunAt: Date.now() - 1000,
      });
    }
    const runtime = {
      LUX_RUNTIME: "local",
      LUX_LOCAL_INSTANCE: `lux-local-${"a".repeat(16)}`,
      LUX_WORKER_IMAGE: `sha256:${"b".repeat(64)}`,
      LUX_WORKER_ORIGIN: "http://host.containers.internal:3100",
      LUX_WORKER_SECCOMP: "/offline/chromium.json",
      LUX_MAX_MACHINES: "20",
    };
    const previous = new Map(
      Object.keys(runtime).map((key) => [key, process.env[key]]),
    );
    const started = new Set<string>();
    const healthy = directory.clerkRequests;
    try {
      Object.assign(process.env, runtime);
      directory.clerkDelayMs = 100;
      await dispatchWithWaitingStart({
        ...noHostedWorkers,
        create: async (runId) => {
          started.add(runId);
          return { id: runId, name: "offline", state: "started", config: {} };
        },
      });
    } finally {
      directory.clerkDelayMs = 0;
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    // Both checks read membership and the user for every start.
    assert.equal(directory.clerkRequests - healthy, 80);
    assert.equal(started.size, 20);
    const completed = await schedules();
    assert.equal(completed.length, 20);
    for (const { owner, data } of completed) {
      const runs = await new PostgresStore(owner).list("run");
      assert.equal(runs.length, 1);
      assert.ok(started.has(runs[0]!.id));
      assert.equal(runs[0]!.startedBy, `service:${data.automationId}`);
      assert.equal(runs[0]!.source, "schedule");
      assert.equal(data.scheduledRuns, 2);
      assert.equal(data.skippedScheduledRuns, undefined);
      assert.ok(data.nextRunAt > data.lastScheduledRunAt);
    }
  } finally {
    directory.waitForMembership = undefined;
    directory.membershipFailureAfter = undefined;
    await personal.query("DELETE FROM lux_jobs WHERE owner=ANY($1)", [owners]);
    await personal.query("DELETE FROM lux_reservations WHERE owner=ANY($1)", [
      owners,
    ]);
    await personal.query("DELETE FROM lux_records WHERE owner=ANY($1)", [
      owners,
    ]);
    await personal.query(
      "DELETE FROM lux_workspace_members WHERE owner=ANY($1)",
      [owners],
    );
  }
}
