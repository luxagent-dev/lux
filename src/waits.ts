import { setTimeout as sleep } from "node:timers/promises";
import { readActionApproval } from "./action-approvals.ts";
import type { ApprovalState } from "./action-approval-policy.ts";
import { ACTIVE, ensure } from "./domain.ts";
import type { QueuedStart, RunState } from "./domain.ts";
import { database } from "./postgres.ts";
import type { PostgresStore } from "./postgres.ts";
import { enforceRate } from "./request-rates.ts";
import { queuedStartView } from "./run-admission.ts";
import { runFinished } from "./run-transitions.ts";

// A wait holds a request open until something changes, so an agent learns of
// it without being asked and without polling. The answer has waiting: true when
// nothing changed in time; the agent calls again.
//
// Routes stop at 60 seconds and MCP clients commonly give up at 60, so a wait
// ends well before that. Nothing runs when no agent is waiting.
const WAIT_MS = 45_000;
// A wait lasts 45 seconds, so this also bounds how many one person has open.
const WAITS_PER_MINUTE = 30;

export async function waitForChange<T extends { waiting: boolean }>(
  {
    store,
    actor,
    signal,
    everyMs,
  }: {
    store: PostgresStore;
    actor: string;
    signal: AbortSignal;
    everyMs: number;
  },
  // One small read. It returns its database connection before each pause.
  read: () => Promise<T>,
): Promise<T> {
  await enforceRate(
    store.pool || database,
    {
      key: `wait:${JSON.stringify([store.owner, actor])}`,
      bucket: "read",
      limit: WAITS_PER_MINUTE,
      storage: "allow",
    },
    new Date(),
  );
  const end = performance.now() + WAIT_MS;
  let current = await read();
  while (current.waiting && performance.now() + everyMs <= end) {
    try {
      await sleep(everyMs, undefined, { signal });
    } catch {
      // The agent hung up, so nobody reads the answer.
      return current;
    }
    current = await read();
  }
  return current;
}

const approvalNext: Record<ApprovalState, string> = {
  pending: "Call this again to keep waiting.",
  approved: "Repeat the original request now with the same values.",
  denied: "The account owner said no. Don't ask again unless they tell you to.",
  expired: "Repeat the original request to get a new link.",
  used: "This approval already ran its request.",
};
export async function approvalWait(store: PostgresStore, id: string) {
  const { state, action, title, expiresAt } = await readActionApproval(
    store,
    id,
  );
  return {
    waiting: state === "pending",
    id,
    action,
    title,
    state,
    expiresAt,
    next: approvalNext[state],
  };
}

// Paused and blocked runs stay as they are until someone acts.
const movingRun = (state: RunState) =>
  ACTIVE.includes(state) && state !== "paused" && state !== "blocked";
export async function runWait(store: PostgresStore, id: string) {
  // The whole run holds its instructions, so read only what the answer needs.
  const row = (
    await store.query(
      `SELECT data->>'state' AS state, data->>'completedAt' AS "completedAt",
        data->>'stopReason' AS "stopReason", data->>'error' AS error
       FROM lux_records WHERE owner=$1 AND kind='run' AND id=$2`,
      [store.owner, id],
    )
  ).rows[0] as
    | {
        state: RunState;
        completedAt: string | null;
        stopReason: string | null;
        error: string | null;
      }
    | undefined;
  ensure(row, "Run not found.", 404);
  const waiting = movingRun(row.state);
  return {
    waiting,
    id,
    state: row.state,
    ...(row.completedAt ? { completedAt: row.completedAt } : {}),
    ...(row.stopReason ? { stopReason: row.stopReason } : {}),
    ...(row.error ? { error: row.error } : {}),
    next: waiting
      ? "Call this again to keep waiting."
      : runFinished(row)
        ? `Read the results with GET /runs/${id}?view=results.`
        : "This run does nothing until someone resumes or stops it. Tell the user.",
  };
}

export async function queuedStartWait(
  store: PostgresStore,
  agentId: string,
  requestedAt: string,
) {
  const agent = (
    await store.query(
      `SELECT data->'queuedStart' AS queued, data->>'queuedStartError' AS error
       FROM lux_records WHERE owner=$1 AND kind='agent' AND id=$2`,
      [store.owner, agentId],
    )
  ).rows[0] as { queued: QueuedStart | null; error: string | null } | undefined;
  ensure(agent, "Agent not found.", 404);
  if (agent.queued)
    return {
      waiting: true,
      agentId,
      state: "queued" as const,
      message: queuedStartView(agentId, agent.queued).message,
      next: "Call this again to keep waiting.",
    };
  if (agent.error)
    return {
      waiting: false,
      agentId,
      state: "failed" as const,
      error: agent.error,
      next: "Tell the user why it did not start.",
    };
  // The queue entry and its run change in one transaction, so a start that
  // left the queue without an error and without a run was canceled.
  const run = (
    await store.query(
      `SELECT id FROM lux_records WHERE owner=$1 AND kind='run'
       AND data->>'agentId'=$2 AND data->>'createdAt'>=$3
       ORDER BY sequence LIMIT 1`,
      [store.owner, agentId, new Date(requestedAt).toISOString()],
    )
  ).rows[0] as { id: string } | undefined;
  return run
    ? {
        waiting: false,
        agentId,
        state: "started" as const,
        runId: run.id,
        next: `Wait for the run with GET /runs/${run.id}/wait.`,
      }
    : {
        waiting: false,
        agentId,
        state: "canceled" as const,
        next: "Start a new run only if the user asks for it.",
      };
}
