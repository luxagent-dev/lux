import { messageLink } from "./message-links.ts";
import { createHmac, timingSafeEqual } from "node:crypto";
import * as z from "zod";
import { isPersonRemoved } from "./account-status.ts";
import { appOrigin } from "./agent-oauth.ts";
import { UserError } from "./domain.ts";
import type { FixRequestStatus } from "./fix-request-status.ts";
import { cancelFixRequest, markFindingFixed } from "./fix-request.ts";
import {
  accessToken,
  graphQL,
  linearLink,
  linearState,
  linearStatus,
} from "./linear.ts";
import { log, withLogContext } from "./operational-logs.ts";
import { allSettled } from "./settled.ts";
import { PostgresStore } from "./postgres.ts";
import { eachOwnerTogether } from "./settled.ts";

// Two-way status sync for findings linked to Linear issues. Connections that
// granted write sync both ways; older connections only show the issue state.
//
// Linear to Lux, on an issue update webhook:
//   the issue moves into a completed state     -> Mark fixed (Lux checks it)
//   the issue leaves completed before a check  -> undo a Mark fixed that came
//                                                 from Linear
// Lux to Linear, when a fix check settles:
//   passed       -> move the issue to completed and comment with the check
//   still_broken -> move a completed issue back to started and comment
//
// Lux records the state it set before Linear echoes it, so the echo changes
// nothing. A closed finding also refuses Mark fixed, so no update can loop.

const LINEAR_ACTOR = "linear";
// Linear retries after a 5-second timeout. Each account costs one API read.
const MAX_LINKS_PER_EVENT = 5;
const openTypes = new Set(["triage", "backlog", "unstarted", "started"]);

export function verifyLinearWebhook(body: Buffer, signature: string | null) {
  const secret = process.env.LINEAR_WEBHOOK_SECRET;
  if (!secret || !signature) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  const actual = Buffer.from(signature, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const webhookSchema = z.object({
  type: z.string(),
  action: z.string(),
  organizationId: z.string().optional(),
  webhookTimestamp: z.number(),
  data: z.object({ id: z.string() }).passthrough(),
});

// Rejects deliveries older or newer than a minute, which Linear recommends
// against replays. Only issue updates on linked issues do any work.
export async function receiveLinearWebhook(payload: unknown, now = Date.now()) {
  const event = webhookSchema.parse(payload);
  if (Math.abs(now - event.webhookTimestamp) > 60_000)
    throw new UserError("Linear webhook is too old.", 400);
  if (event.type !== "Issue" || event.action !== "update") return 0;
  const links = (
    await new PostgresStore("__linear__").query(
      `SELECT l.owner,l.finding_id FROM lux_linear_links l
       JOIN lux_linear_connections c ON c.owner=l.owner
       WHERE l.issue_id=$1 AND ($2::text IS NULL OR c.workspace_id=$2)
       ORDER BY l.created_at LIMIT $3`,
      [event.data.id, event.organizationId ?? null, MAX_LINKS_PER_EVENT],
    )
  ).rows as { owner: string; finding_id: string }[];
  // Findings of one account on the same issue share one read.
  const reads = new Map<string, ReturnType<typeof readIssueState>>();
  await eachOwnerTogether(links, Infinity, (link) =>
    withLogContext({ owner: link.owner }, () =>
      refreshLinearIssueState(
        new PostgresStore(link.owner),
        link.finding_id,
        reads,
      ).catch((error) =>
        log.error("A Linear issue update was not applied.", error),
      ),
    ),
  );
  return links.length;
}

async function readIssueState(store: PostgresStore, issueId: string) {
  const data = await graphQL<{ issue: { state: unknown } | null }>(
    await accessToken(store),
    "query($id: String!) { issue(id: $id) { state { name type } } }",
    { id: issueId },
  );
  return data.issue ? linearState.parse(data.issue.state) : undefined;
}

// Reads the issue's current state from Linear instead of trusting the
// webhook body, then applies the change to the finding. A duplicate follows its
// original's issue, which can be another one than the event's.
async function refreshLinearIssueState(
  store: PostgresStore,
  findingId: string,
  reads: Map<string, ReturnType<typeof readIssueState>>,
) {
  const link = await linearLink(store, findingId);
  if (!link) return;
  const key = `${store.owner} ${link.id}`;
  const reading = reads.get(key) ?? readIssueState(store, link.id);
  reads.set(key, reading);
  const next = await reading;
  if (!next) return;
  await saveIssueState(store, link.id, next);
  if (!(await linearStatus(store)).syncsStatus) return;
  const before = link.state?.type;
  if (next.type === "completed" && before !== "completed") {
    try {
      await markFindingFixed(store, findingId, LINEAR_ACTOR);
    } catch (error) {
      // A closed or duplicate finding has nothing to confirm.
      if (!(error instanceof UserError)) throw error;
    }
  } else if (before === "completed" && openTypes.has(next.type)) {
    const finding = await store.get("finding", findingId);
    if (
      finding.fixRequest &&
      !finding.fixRequest.settledAt &&
      finding.fixRequest.requestedBy === LINEAR_ACTOR
    )
      await cancelFixRequest(store, findingId, LINEAR_ACTOR);
  }
}

async function saveIssueState(
  store: PostgresStore,
  issueId: string,
  state: z.infer<typeof linearState>,
) {
  await store.query(
    "UPDATE lux_linear_links SET issue_state_name=$3,issue_state_type=$4 WHERE owner=$1 AND issue_id=$2",
    [store.owner, issueId, state.name, state.type],
  );
}

const teamStates = z.object({
  state: linearState,
  team: z.object({
    states: z.object({
      nodes: z.array(
        linearState.extend({ id: z.string(), position: z.number() }),
      ),
    }),
  }),
});

// Reports a settled fix check on the linked issue. Inconclusive checks are
// not reported; the issue keeps whatever state the team gave it.
export async function reportFixCheckToLinear(
  store: PostgresStore,
  findingId: string,
  status: FixRequestStatus,
) {
  if (status.state !== "passed" && status.state !== "still_broken") return;
  const [removed, connection, link] = await Promise.all([
    isPersonRemoved(store),
    linearStatus(store),
    linearLink(store, findingId),
  ]);
  if (removed || !connection.syncsStatus || !link) return;
  const origin = appOrigin();
  const token = await accessToken(store);
  const [data, run] = await Promise.all([
    graphQL<{ issue: unknown }>(
      token,
      "query($id: String!) { issue(id: $id) { state { name type } team { states { nodes { id name type position } } } } }",
      { id: link.id },
    ),
    messageLink("linear", store, origin, "run", status.runId),
  ]);
  if (!data.issue) return;
  const issue = teamStates.parse(data.issue);
  const passed = status.state === "passed";
  const move = passed
    ? issue.state.type !== "completed" && "completed"
    : issue.state.type === "completed" && "started";
  const target = move
    ? issue.team.states.nodes
        .filter((state) => state.type === move)
        .sort((a, b) => a.position - b.position)[0]
    : undefined;
  // Record first, so the webhook echo of this change does nothing.
  if (target) await saveIssueState(store, link.id, target);
  // The comment says what the check found, so it stands without the move.
  await allSettled([
    ...(target
      ? [
          graphQL(
            token,
            "mutation($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success } }",
            { id: link.id, stateId: target.id },
          ),
        ]
      : []),
    graphQL(
      token,
      "mutation($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success } }",
      {
        issueId: link.id,
        body: passed
          ? `Lux checked the fix and the bug is gone. [View the check](${run})`
          : `Lux checked the fix and the bug is still there. [View the check](${run})`,
      },
    ),
  ]);
}
