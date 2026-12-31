import { isPersonRemoved } from "./account-status.ts";
import { ACTIVE } from "./domain.ts";
import { database, PostgresStore } from "./postgres.ts";

// What still starts runs or sends messages in workspace o.owner. This is what
// stopRemovedPersonWork ends, so a finished workspace is not selected again. A
// blocked run counts unless its worker is gone or uncertain: a worker that is
// gone can't finish the stop, and an uncertain one waits for an operator.
const leftover = `(
  EXISTS(SELECT 1 FROM lux_webhooks w WHERE w.owner=o.owner)
  OR EXISTS(SELECT 1 FROM lux_run_admissions a WHERE a.owner=o.owner)
  OR EXISTS(SELECT 1 FROM lux_schedule_waits s WHERE s.owner=o.owner)
  OR EXISTS(SELECT 1 FROM lux_deployment_rules d WHERE d.owner=o.owner AND d.enabled)
  OR EXISTS(SELECT 1 FROM lux_preview_checks c WHERE c.owner=o.owner AND c.state IN ('waiting','running','reporting'))
  OR EXISTS(SELECT 1 FROM lux_records r WHERE r.owner=o.owner AND (
    (r.kind='agent' AND (r.data ?| ARRAY['nextRunAt','cronExpression'] OR (r.data->>'intervalMinutes')::int>0))
    OR (r.kind='project' AND (r.data#>>'{verificationSettings,enabled}'='true' OR r.data#>>'{repairSettings,enabled}'='true'))
    OR (r.kind='run' AND r.data->>'state'=ANY($1::text[]) AND (r.data->>'state'<>'blocked'
      OR (r.data->>'completedAt' IS NULL AND NOT EXISTS(
        SELECT 1 FROM lux_jobs j WHERE j.run_id=r.id AND j.state NOT IN ('queued','launching','active'))))))))`;
const stoppable = ACTIVE.filter(
  (state) => !["stopping", "cleaning"].includes(state),
);

// The workspaces of people removed from a self-hosted server that need work.
export async function removedPersonWorkspaces() {
  const { rows } = await database().query<{ owner: string }>(
    `SELECT o.owner FROM (
       SELECT 'local:'||id AS owner FROM lux_local_people WHERE removed_at IS NOT NULL) o
     WHERE ${leftover} ORDER BY random() LIMIT 100`,
    [stoppable],
  );
  return rows.map((row) => row.owner);
}

// Ends everything that starts runs or sends messages in a removed person's own
// workspace. Runs in progress stop the way they do for a deleted hosted account.
// Projects, agents, runs and findings stay.
export async function stopRemovedPersonWork(store: PostgresStore) {
  // Runs come first. A part that fails doesn't keep the others going.
  const parts = [
    () => stopRuns(store),
    () => stopSchedules(store),
    () => stopAutomaticWork(store),
    () => stopDeployments(store),
    // Deleting a destination also deletes its waiting alerts.
    () => store.query("DELETE FROM lux_webhooks WHERE owner=$1", [store.owner]),
  ];
  let failure: Error | undefined;
  await store.transaction(async () => {
    if (!(await isPersonRemoved(store))) return;
    // A locked part is left for the regular job instead of adding a long wait.
    // This ends with the transaction.
    await store.query("SET LOCAL lock_timeout='2s'");
    for (const part of parts)
      try {
        await store.savepoint<unknown>(part);
      } catch (error) {
        failure ??= error as Error;
      }
  });
  if (failure) throw failure;
}

async function stopRuns(store: PostgresStore) {
  // Nothing would finish stopping a blocked run whose worker is already gone.
  const ended = await store.query(
    "SELECT run_id FROM lux_jobs WHERE owner=$1 AND state='retired'",
    [store.owner],
  );
  const gone = new Set(ended.rows.map((job) => job.run_id));
  for (const run of await store.active())
    if (
      !["stopping", "cleaning"].includes(run.state) &&
      !(run.state === "blocked" && gone.has(run.id))
    )
      await store.update("run", run.id, {
        state: "stopping",
        stopReason: "Account removed",
      });
  await store.query(
    "UPDATE lux_jobs SET expires_at=now(),state=CASE WHEN state='blocked' THEN 'retiring' ELSE state END WHERE owner=$1 AND state<>'retired'",
    [store.owner],
  );
}

async function stopSchedules(store: PostgresStore) {
  await store.query("DELETE FROM lux_run_admissions WHERE owner=$1", [
    store.owner,
  ]);
  await store.query(
    `UPDATE lux_records SET data=(data-'nextRunAt'-'cronExpression'-'scheduleWaitingSince'-'queuedStart') || '{"intervalMinutes":0}'::jsonb
     WHERE owner=$1 AND kind='agent'
       AND (data ?| ARRAY['nextRunAt','cronExpression','queuedStart'] OR (data->>'intervalMinutes')::int>0)`,
    [store.owner],
  );
  await store.query("DELETE FROM lux_schedule_waits WHERE owner=$1", [
    store.owner,
  ]);
}

async function stopAutomaticWork(store: PostgresStore) {
  for (const [settings, enabledAt] of [
    ["verificationSettings", "verificationEnabledAt"],
    ["repairSettings", "repairEnabledAt"],
  ])
    await store.query(
      `UPDATE lux_records SET data=jsonb_set(data-$3::text,ARRAY[$2::text,'enabled'],'false')
       WHERE owner=$1 AND kind='project' AND data#>>ARRAY[$2::text,'enabled']='true'`,
      [store.owner, settings, enabledAt],
    );
}

async function stopDeployments(store: PostgresStore) {
  await store.query(
    "UPDATE lux_deployment_rules SET enabled=false,updated_at=now() WHERE owner=$1 AND enabled",
    [store.owner],
  );
  await store.query(
    `UPDATE lux_preview_checks SET state='skipped',reason='The account was removed.',updated_at=now()
     WHERE owner=$1 AND state IN ('waiting','running','reporting')`,
    [store.owner],
  );
}
