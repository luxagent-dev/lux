import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import {
  activeAdministrator,
  TOKEN_CREATOR_ACTIVE,
} from "./administrator-conditions.ts";
import { agentSchema, ensure, UserError } from "./domain.ts";
import type { Agent, AgentInput } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";

type Selection = Pick<Agent, "id" | "automationId">;

// Only a confirmed denial can turn off an existing schedule.
export class AutomationDenied extends UserError {
  constructor(
    message = "Ask an administrator to save the agent and set its schedule again.",
  ) {
    super(message, 403);
  }
}

export class AutomationLookupError extends UserError {
  constructor() {
    super("Could not verify automation access. Try again later.", 503);
  }
}

// Schedules, waiting starts and follow-ups share a dispatch tick. Remember
// only directory failures for that tick, never a successful authorization.
const failedDirectories = new AsyncLocalStorage<Set<string>>();
export function withAutomationDispatch<T>(work: () => Promise<T>) {
  return failedDirectories.run(new Set(), work);
}

// All batches share a deadline across their checks. Only scheduled runs
// reserve one possible failure per in-flight start.
const directoryBudget = new AsyncLocalStorage<{
  deadline: number;
  failuresLeft?: number;
  parallelReads?: boolean;
}>();
const batchDeadline = Symbol();
const maxOwners = 3;

// Keep workspace order. Starts in the same workspace would just hold extra
// database connections waiting on the same lock.
function takeBatch<Row extends { owner: string }>(
  pending: Row[],
  limit: number,
) {
  const batch: Row[] = [];
  while (batch.length < limit) {
    const index = pending.findIndex(
      (row) => !batch.some((other) => other.owner === row.owner),
    );
    if (index < 0) break;
    batch.push(...pending.splice(index, 1));
  }
  return batch;
}

// A failed directory only postpones that company's follow-ups. Keep the
// dispatch's per-company failures and bound every lookup by the same deadline.
export function runFollowUpBatch<Row extends { owner: string }>(
  rows: Row[],
  deadline: number,
  start: (row: Row) => Promise<void>,
) {
  return directoryBudget.run({ deadline }, async () => {
    const pending = rows.slice();
    while (pending.length)
      await Promise.all(takeBatch(pending, maxOwners).map(start));
  });
}

export function runScheduleBatch<
  Schedule extends {
    owner: string;
    id: string;
    standby?: boolean;
    directory?: boolean;
  },
>(
  rows: Schedule[],
  deadline: number,
  start: (row: Schedule) => Promise<unknown>,
) {
  const budget = { deadline, failuresLeft: maxOwners, parallelReads: false };
  return directoryBudget.run(budget, async () => {
    const pending = rows.filter((row) => !row.standby);
    const standby = rows.filter((row) => row.standby);
    while (pending.length) {
      // Once no directory calls remain, spend those checks on waits
      // instead. The hint can postpone a check, never authorize a start.
      if (!budget.failuresLeft && standby.length) {
        for (let i = pending.length - 1; i >= 0 && standby.length; i--) {
          if (!pending[i]!.directory || pending[i]!.standby) continue;
          while (standby[0]?.directory) standby.shift();
          if (!standby.length) break;
          pending.splice(i, 1);
          pending.push(standby.shift()!);
        }
      }
      // After three failures, schedules without a directory still run.
      const batch = takeBatch(pending, Math.max(1, budget.failuresLeft));
      await Promise.all(batch.map(start));
      // With two slots available, a batch of one means only one workspace
      // remains. Its first start probed membership alone in case of outage.
      // Overlap the two reads on subsequent starts, keeping starts serial.
      budget.parallelReads = batch.length === 1 && budget.failuresLeft >= 2;
    }
    // Only renew waits, never admit extra starts. Stay inside the original
    // lookup deadline and failure budget.
    for (const row of standby.slice(0, 2)) {
      if (Date.now() >= deadline) break;
      await start(row);
    }
  });
}

// A service token delegates its own identity only. A token on an administrator
// account does not carry the administrator's other permissions by default.
export function requireAutomationAuthority(store: PostgresStore, id?: string) {
  if (!id || !store.owner.startsWith("workspace:")) return;
  const context = currentWorkspaceRequest();
  ensure(
    context?.company &&
      context.owner === store.owner &&
      context.scopes.includes("run") &&
      (context.scopes.includes("admin") ||
        (context.serviceTokenId &&
          context.serviceAccountId === id.toLowerCase() &&
          context.scopes.includes("write"))),
    "Your workspace role does not permit this operation.",
    403,
  );
  return context;
}

// A rename still requires permission, but it does not delegate the work to
// the token or connected app that changed the label.
export async function authorizeAutomationEdit(
  store: PostgresStore,
  current: Agent,
  input: AgentInput,
) {
  const automationId = input.automationId ?? current.automationId;
  if (!automationId || !store.owner.startsWith("workspace:")) return;
  if (
    input.name !== current.name &&
    isDeepStrictEqual(
      { ...agentSchema.parse(current), name: input.name },
      { ...agentSchema.parse(input), automationId },
    )
  ) {
    requireAutomationAuthority(store, automationId);
    return;
  }
  await saveAutomationGrant(store, current, automationId);
}

// Keep the grant out of agent responses, snapshots and copies. The agent and
// its grant commit together under the workspace lock.
export async function saveAutomationGrant(
  store: PostgresStore,
  agent: Selection,
  automationId = agent.automationId,
) {
  const context = requireAutomationAuthority(store, automationId);
  if (!context) return;
  if (agent.automationId !== automationId)
    requireAutomationAuthority(store, agent.automationId);
  const saved = await store.query(
    `INSERT INTO lux_automation_grants(owner,agent_id,service_account_id,actor,access_kind,access_id)
     SELECT s.owner,$2,s.id,$4,$5,$6 FROM lux_workspace_service_accounts s
     WHERE s.owner=$1 AND s.id=$3 AND s.revoked_at IS NULL AND s.role IN ('admin','operator')
     ON CONFLICT(owner,agent_id) DO UPDATE SET service_account_id=EXCLUDED.service_account_id,
       actor=EXCLUDED.actor,access_kind=EXCLUDED.access_kind,access_id=EXCLUDED.access_id`,
    [
      store.owner,
      agent.id,
      automationId,
      context.actor,
      context.serviceTokenId ? "token" : (context.accessKind ?? null),
      context.serviceTokenId ?? context.accessId ?? null,
    ],
  );
  ensure(
    saved.rowCount,
    "The workspace automation service account is unavailable.",
    403,
  );
  await requireActiveAutomationGrant(store, { id: agent.id, automationId });
}

// Recheck the exact credential, including its current scopes and issuer.
// A browser grant belongs to the administrator, independent of session expiry.
export async function requireActiveAutomationGrant(
  store: PostgresStore,
  agent: Selection,
) {
  const { rows } = await store.query(
    `SELECT g.actor, d.enabled AS directory
     FROM lux_automation_grants g
     LEFT JOIN lux_workspace_directory d ON d.owner=g.owner
     WHERE g.owner=$1 AND g.agent_id=$2 AND g.service_account_id=$3
       AND CASE WHEN g.actor LIKE 'service:%' THEN
         g.access_kind='token' AND EXISTS (
           SELECT 1 FROM lux_customer_tokens t
           JOIN lux_workspace_service_accounts s ON s.owner=t.owner AND s.id=t.service_account_id
           WHERE s.owner=g.owner AND 'service:'||s.id=g.actor AND s.revoked_at IS NULL
             AND t.id=g.access_id AND t.revoked_at IS NULL AND t.expires_at>now()
             AND t.scopes @> ARRAY['write','run'] AND ${TOKEN_CREATOR_ACTIVE}
             AND (s.id=g.service_account_id OR (s.role='admin' AND 'admin'=ANY(t.scopes))))
       ELSE
         EXISTS (SELECT 1 FROM lux_workspace_members m
                 WHERE m.owner=g.owner AND m.actor=g.actor AND ${activeAdministrator})
         AND NOT EXISTS (SELECT 1 FROM lux_openai_keys k WHERE k.owner=g.actor AND k.deleted_at IS NOT NULL)
         AND CASE g.access_kind
           WHEN 'token' THEN EXISTS (
             SELECT 1 FROM lux_customer_tokens t WHERE t.owner=g.actor AND t.id=g.access_id
               AND t.revoked_at IS NULL AND t.expires_at>now() AND t.scopes @> ARRAY['admin','write','run'])
           WHEN 'oauth' THEN EXISTS (
             SELECT 1 FROM lux_agent_connections c WHERE c.owner=g.actor AND c.id=g.access_id
               AND c.revoked_at IS NULL AND c.expires_at>now() AND c.scopes @> ARRAY['admin','write','run'])
           ELSE g.access_kind IS NULL
         END
       END`,
    [store.owner, agent.id, agent.automationId],
  );
  const grant = rows[0];
  if (!grant) throw new AutomationDenied();
  if (grant.directory && !grant.actor.startsWith("service:")) {
    const failed = failedDirectories.getStore();
    if (failed?.has(store.owner)) throw new AutomationLookupError();
    const budget = directoryBudget.getStore();
    const { workspaceOwnerActive } = await import("./workspace-directory.ts");
    const remaining = budget ? budget.deadline - Date.now() : Infinity;
    if (budget?.failuresLeft === 0 || remaining <= 0)
      throw new AutomationLookupError();
    // The SDK has no abort option. Bound both read-only requests together
    // so a late response cannot hold the transaction or authorize a run.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active: boolean;
    try {
      active = await Promise.race([
        workspaceOwnerActive(store, grant.actor, budget?.parallelReads),
        new Promise<never>((_, reject) => {
          timer =
            remaining < 1000
              ? setTimeout(reject, remaining, batchDeadline)
              : setTimeout(reject, 1000);
        }),
      ]);
    } catch (error) {
      // Running out of batch time says nothing about this directory.
      // Waiting starts and follow-ups can still check it in this tick.
      if (error !== batchDeadline) {
        failed?.add(store.owner);
        if (budget?.failuresLeft !== undefined) budget.failuresLeft--;
      }
      throw new AutomationLookupError();
    } finally {
      clearTimeout(timer);
    }
    if (!active) throw new AutomationDenied();
  }
}
