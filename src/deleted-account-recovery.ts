import { cleanupAcknowledgementSchema } from "./deleted-account-recovery-inputs.ts";
import { isOperator } from "./account-allowances.ts";
import { eraseDeletedAccountKey } from "./account-openai.ts";
import {
  requireAccountNotDeleted,
  withInternalCleanup,
} from "./account-status.ts";
import type { CustomerAccess } from "./customer-access.ts";
import { ensure } from "./domain.ts";
import { PostgresStore } from "./postgres.ts";
import { evaluateRunCleanup } from "./run-cleanup.ts";

// An operator attests to independent target work. This never makes a provider
// call, restarts compute, or substitutes a terminal state for closed sessions.
export function canAcknowledgeDeletedAccountCleanup(
  owner: string,
  access?: CustomerAccess,
) {
  return (
    isOperator(owner) &&
    (!access ||
      (access.owner === owner &&
        access.scopes.includes("observe") &&
        access.scopes.includes("cleanup")))
  );
}

export function requireCleanupAcknowledgementAccess(
  owner: string,
  access?: CustomerAccess,
) {
  ensure(isOperator(owner), "Operator access is required.", 403);
  ensure(
    canAcknowledgeDeletedAccountCleanup(owner, access),
    "Operator recovery requires observe and cleanup permission.",
    403,
  );
}

export async function acknowledgeDeletedAccountCleanup(
  actor: PostgresStore,
  input: unknown,
  access?: CustomerAccess,
) {
  requireCleanupAcknowledgementAccess(actor.owner, access);
  const data = cleanupAcknowledgementSchema.parse(input);
  ensure(
    `clerk:${data.userId}` !== actor.owner,
    "Choose a deleted customer account.",
    409,
  );
  return actor.transaction(async () => {
    await requireAccountNotDeleted(actor);
    const store = new PostgresStore(`clerk:${data.userId}`, actor.pool);
    // Authenticate the live actor above; deleted target mutations are permitted
    // only inside this narrowly scoped service boundary.
    return withInternalCleanup(() =>
      store.transaction(async () => {
        const deleted = await store.query(
          "SELECT 1 FROM lux_openai_keys WHERE owner=$1 AND deleted_at IS NOT NULL",
          [store.owner],
        );
        ensure(
          deleted.rowCount === 1,
          "Account must be deleted before recovery.",
          409,
        );
        let run = await store.get("run", data.runId);
        const worker =
          (
            await store.query(
              "SELECT state FROM lux_jobs WHERE owner=$1 AND run_id=$2",
              [store.owner, run.id],
            )
          ).rows[0] || null;
        const sessions = (
          await store.query(
            "SELECT session_id,closed FROM lux_sessions WHERE owner=$1 AND run_id=$2",
            [store.owner, run.id],
          )
        ).rows;
        ensure(
          evaluateRunCleanup(run, worker, sessions, []).cleanupComplete,
          "Compute and sessions must have confirmed cleanup before target recovery.",
          409,
        );
        let resources = await store.forRun("resource", run.id);
        const selected = data.resourceIds.map((id) => {
          const resource = resources.find((item) => item.id === id);
          ensure(resource, "Resource does not belong to this run.", 404);
          return resource;
        });
        if (data.resolveUncertainWrite)
          ensure(
            resources.every(
              (resource) =>
                resource.state === "complete" ||
                data.resourceIds.includes(resource.id),
            ),
            "Acknowledge all pending resources before resolving uncertain writes.",
            409,
          );
        const acknowledgement = {
          operator: actor.owner,
          at: new Date().toISOString(),
          confirmation: data.confirmation,
        };
        let changed = false;
        for (const resource of selected)
          if (resource.state !== "complete") {
            await store.update("resource", resource.id, {
              state: "complete",
              error: undefined,
              cleanupAcknowledgement: acknowledgement,
            });
            changed = true;
          }
        if (data.resolveUncertainWrite && run.uncertainWrite) {
          run = await store.update("run", run.id, {
            uncertainWrite: false,
          });
          changed = true;
        }
        if (changed)
          await store.event(
            run.id,
            `Operator acknowledged target cleanup (${actor.owner}): ${data.confirmation}`,
          );
        await eraseDeletedAccountKey(store);
        resources = await store.forRun("resource", run.id);
        const remaining = await store.query(
          `SELECT 1 WHERE
      EXISTS(SELECT 1 FROM lux_openai_keys WHERE owner=$1 AND value IS NOT NULL)
      OR EXISTS(SELECT 1 FROM lux_secrets WHERE owner=$1)
      OR EXISTS(SELECT 1 FROM lux_github_installations WHERE owner=$1)
      OR EXISTS(SELECT 1 FROM lux_trace_secrets WHERE owner=$1)`,
          [store.owner],
        );
        return {
          resourceIds: data.resourceIds,
          uncertainWrite: !!run.uncertainWrite,
          cleanupComplete:
            !run.uncertainWrite &&
            evaluateRunCleanup(run, worker, sessions, resources)
              .cleanupComplete,
          cleanupAccessRetained: !!remaining.rowCount,
        };
      }),
    );
  });
}
