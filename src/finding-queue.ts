import { isPersonRemoved } from "./account-status.ts";
import {
  identityKind,
  inviteesNeedAccount,
  isPersonOwner,
  memberId,
  personOwner,
} from "./identity.ts";
import {
  currentWorkspaceRequest,
  requireWorkspaceGrant,
} from "./workspace-request.ts";
import { findingDateBounds } from "./finding-dates.ts";
import { isNotABugState } from "./finding-decision.ts";
import { findingQueueQuerySchema } from "./finding-query.ts";
import { isFindingSnoozed } from "./finding-snooze-status.ts";
import { snoozeDeadline, changeSnooze } from "./finding-snooze.ts";
export { findingQueueQuerySchema } from "./finding-query.ts";
import { siteOrigins } from "./site.ts";
import { findingRepairs, repairProgress } from "./finding-repair-progress.ts";
import { presentFinding } from "./finding-reading.ts";
import { randomBytes, randomUUID } from "node:crypto";
import * as z from "zod";
import { ensure, UserError } from "./domain.ts";
import {
  cancelInvitationsTo,
  personAddresses,
  verifiedAddress,
} from "./administrator-access.ts";
import {
  cancelInvitationsFrom,
  FINDING_INVITER_ACTIVE,
  FINDING_QUEUE_ACTIVE,
  INVITATION_ENDED,
  inviterAccountActive,
} from "./invitation-access.ts";
import {
  removeAllRecipients,
  removeRecipientAddresses,
} from "./alert-recipients.ts";
import type { Finding } from "./domain.ts";
import { PostgresStore } from "./postgres.ts";
import { digest } from "./secrets.ts";
import {
  findingTeamInviteSchema,
  findingTeamInviteAcceptSchema,
} from "./finding-team-inputs.ts";
import {
  checkedFindingSql,
  findingIsFixedSql,
  findingResolutions,
  resolutionRunSql,
} from "./fix-check.ts";
import type { ResolutionRun } from "./fix-check.ts";
import { ACTIONABLE_FINDING_SQL } from "./bug-suggestions.ts";
import { findingTagsSchema, sameFindingTags } from "./finding-tags.ts";
import {
  defaultWorkflow,
  workflowSchema,
  workflowStateSchema,
} from "./finding-workflow.ts";
export {
  defaultWorkflow,
  workflowSchema,
  workflowStateSchema,
} from "./finding-workflow.ts";

const snoozedUntilSchema = z.iso.datetime({ offset: true }).nullable();

export const findingQueueUpdateSchema = z
  .object({
    snoozedUntil: snoozedUntilSchema.optional(),
    state: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,39}$/)
      .optional(),
    priority: z.enum(["urgent", "high", "normal", "low"]).optional(),
    assigneeId: z.string().max(200).nullable().optional(),
    reason: z.string().trim().max(2000).optional(),
    note: z.string().max(4000).nullable().optional(),
    // Replaces the whole tag set, so a repeated request has the same result.
    tags: findingTagsSchema.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "Choose a queue change.");

type WorkflowState = z.infer<typeof workflowStateSchema>;

async function lockWorkspace(store: PostgresStore) {
  await store.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    `lux-finding-queue:${store.owner}`,
  ]);
}

export async function getFindingWorkflow(
  store: PostgresStore,
): Promise<{ states: WorkflowState[] }> {
  const result = await store.query(
    "SELECT states FROM lux_finding_workflows WHERE owner=$1",
    [store.owner],
  );
  return { states: result.rows[0]?.states || defaultWorkflow };
}

export async function saveFindingWorkflow(store: PostgresStore, raw: unknown) {
  const { states } = workflowSchema.parse(raw);
  return store.transaction(async () => {
    await lockWorkspace(store);
    const removed = await store.query(
      `SELECT 1 FROM lux_records WHERE owner=$1 AND kind='finding'
       AND data->>'queueState'<>'' AND data->>'queueState'<>ALL($2::text[]) LIMIT 1`,
      [store.owner, states.map((state) => state.key)],
    );
    ensure(
      !removed.rowCount,
      "Move findings out of states that you plan to remove, then save the workflow.",
      409,
    );
    await store.query(
      `INSERT INTO lux_finding_workflows(owner,states) VALUES($1,$2)
       ON CONFLICT(owner) DO UPDATE SET states=EXCLUDED.states,updated_at=now()`,
      [store.owner, JSON.stringify(states)],
    );
    return { states };
  });
}

function stateOf(finding: Finding, states: WorkflowState[]) {
  const key = finding.queueState || "triage";
  return states.find((state) => state.key === key) || states[0]!;
}

// Shown for a kept finding whose project was deleted.
export const REMOVED_PROJECT_NAME = "Removed project";

export async function listFindingQueue(
  store: PostgresStore,
  raw: unknown = {},
  reader = memberId(store.owner),
  // An export reads more findings at once than one page may hold.
  limit?: number,
) {
  const query = findingQueueQuerySchema.parse(raw);
  // Filter on the resolution the results show, derived from fix checks. The
  // stored value is missing after saved-procedure checks and can go stale.
  const storedResolution = "AND data->>'resolution' IS DISTINCT FROM 'fixed'";
  ensure(
    ACTIONABLE_FINDING_SQL.includes(storedResolution),
    "The actionable finding filter changed.",
    500,
  );
  const actionable = ACTIONABLE_FINDING_SQL.replace(
    storedResolution,
    query.feedStatus === "reviewed" ? "" : `AND NOT ${findingIsFixedSql}`,
  );
  const feedFilter = !query.feedStatus
    ? ""
    : query.feedStatus === "reviewed"
      ? `AND (coalesce(data->>'queueState','triage')=ANY($9::text[]) OR ${findingIsFixedSql})`
      : "AND NOT (coalesce(data->>'queueState','triage')=ANY($9::text[]))";
  const { states } = await getFindingWorkflow(store);
  const closedKeys = states
    .filter((state: WorkflowState) => state.category !== "open")
    .map((state: WorkflowState) => state.key);
  const unreadFilter = (readerIndex: number) =>
    `AND (NOT $${readerIndex + 1}::boolean OR data#>>ARRAY['readBy',$${readerIndex}::text] IS NULL)`;
  const origins = query.site ? siteOrigins(query.site) : null;
  const now = new Date().toISOString();
  const dates = findingDateBounds(query, new Date(now));
  const dateFilter = (
    index: number,
  ) => `AND ($${index}::date IS NULL OR (data->>'createdAt')::timestamptz >= ($${index}::date::timestamp AT TIME ZONE $${index + 2}::text))
    AND ($${index + 1}::date IS NULL OR (data->>'createdAt')::timestamptz < (($${index + 1}::date + 1)::timestamp AT TIME ZONE $${index + 2}::text))`;
  const created = "data->>'createdAt'";
  const priority =
    "CASE coalesce(data->>'priority','normal') WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END";
  const order = {
    // Someone who typed a whole code wants that finding, not NOR-12 for NOR-1.
    default: [
      ["CASE WHEN lower(data->>'code')=lower($3) THEN 0 ELSE 1 END", "ASC"],
      [`CASE WHEN $10::boolean THEN ${created} ELSE NULL END`, "DESC"],
      [priority, "ASC"],
      [`coalesce(data->>'updatedAt',${created})`, "DESC"],
      ["id", "DESC"],
    ],
    newest: [
      [created, "DESC"],
      ["id", "DESC"],
    ],
    oldest: [
      [created, "ASC"],
      ["id", "ASC"],
    ],
    severity: [
      [
        "CASE data->>'severity' WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END",
        "ASC",
      ],
      [created, "DESC"],
      ["id", "DESC"],
    ],
    priority: [
      [priority, "ASC"],
      [created, "DESC"],
      ["id", "DESC"],
    ],
  }[query.sort];
  const orderBy = order.map(([, way], key) => `k${key} ${way}`).join(",");
  const snoozeFilter = (index: number) =>
    `AND ($${index}::text='all' OR (coalesce(data->>'snoozedUntil','') > $${index + 1}::text)=($${index}::text='snoozed'))`;
  // Exact tag match without regard to case; "checkout" never matches
  // "checkout-v2".
  const tagFilter = (index: number) =>
    `AND ($${index}::text IS NULL OR EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(coalesce(data->'tags','[]'::jsonb)) t
      WHERE lower(t)=lower($${index}::text)))`;
  // The words a finding shows: its title, page, what happened, code and tags.
  const matchesText = `strpos(lower(concat_ws(' ',data->>'title',data->>'surface',data->>'actual',data->>'code',
      (SELECT string_agg(t,' ') FROM jsonb_array_elements_text(coalesce(data->'tags','[]'::jsonb)) t))), lower($3)) > 0`;
  const siteFilter = (index: number) =>
    `AND ($${index}::text[] IS NULL OR data->>'projectId' IN (
      SELECT id::text FROM lux_records WHERE owner=$1 AND kind='project'
        AND data->>'origin'=ANY($${index}::text[])
    ))`;
  const [listed, projects, openCounts, tags] = await Promise.all([
    // Filter the workspace's findings once. The total and the selection cover
    // the entire filtered list; the page is one part of it.
    store.query(
      `WITH matching AS MATERIALIZED (
         SELECT id,data#>>ARRAY['readBy',$11::text] IS NULL AS unread,${order.map(([sql], key) => `${sql} AS k${key}`).join(",")}
         FROM lux_records
         WHERE owner=$1 AND kind='finding'
           AND coalesce(data->>'status','') <> 'duplicate'
           AND ($2='' OR data->>'projectId'=$2)
           AND ($24::text[] IS NULL OR data->>'projectId'=ANY($24::text[]))
           AND ($3='' OR ${matchesText})
           AND ($4::text IS NULL OR coalesce(data->>'queueState','triage')=$4)
           AND ($5::text IS NULL OR coalesce(data->>'priority','normal')=$5)
           AND ($6::text IS NULL OR data->>'severity'=$6)
           AND ($7::text IS NULL OR coalesce(data->>'assigneeId','')=$7)
           AND ($8::boolean OR NOT (coalesce(data->>'queueState','triage')=ANY($9::text[])))
           AND (NOT $10::boolean OR (${actionable})) ${feedFilter} ${unreadFilter(11)} ${siteFilter(13)} ${snoozeFilter(14)} ${dateFilter(16)} ${tagFilter(19)}
           AND (NOT $20::boolean OR coalesce(data->>'assigneeId','')=$11)
       )
       SELECT count(*)::int AS total,
         count(*) FILTER (WHERE unread)::int AS unread,
         coalesce(array_agg(id) FILTER (WHERE id=ANY($21::uuid[])),'{}') AS selected,
         (SELECT coalesce(jsonb_agg(f.data ORDER BY ${orderBy}),'[]') FROM (
             SELECT * FROM matching ORDER BY ${orderBy} LIMIT $23 OFFSET $22) page
           JOIN lux_records f ON f.owner=$1 AND f.kind='finding' AND f.id=page.id) AS page
       FROM matching`,
      [
        store.owner,
        query.projectId || "",
        query.search,
        query.state || null,
        query.priority || null,
        query.severity || null,
        query.assigneeId === undefined ? null : query.assigneeId,
        query.feedStatus ? true : query.includeClosed,
        closedKeys,
        query.actionableOnly,
        reader,
        query.unreadOnly,
        origins,
        query.snooze,
        now,
        dates.from,
        dates.to,
        query.timeZone,
        query.tag || null,
        query.assignedToMe,
        query.selectedIds ?? [],
        (query.page - 1) * query.pageSize,
        limit ?? query.pageSize,
        query.projectIds ?? null,
      ],
    ),
    store
      .query(
        "SELECT data->>'id' id,data->>'name' name,data->>'origin' origin FROM lux_records WHERE owner=$1 AND kind='project' ORDER BY sequence DESC LIMIT 1000",
        [store.owner],
      )
      .then(
        (result) =>
          result.rows as { id: string; name: string; origin: string }[],
      ),
    // What the list without filters would show for each project.
    store
      .query(
        `SELECT data->>'projectId' AS id,count(*)::int AS open FROM lux_records
         WHERE owner=$1 AND kind='finding'
           AND coalesce(data->>'status','') <> 'duplicate'
           AND NOT (coalesce(data->>'queueState','triage')=ANY($2::text[]))
           AND coalesce(data->>'snoozedUntil','') <= $3
         GROUP BY 1`,
        [store.owner, closedKeys, now],
      )
      .then(
        (result) =>
          new Map(result.rows.map((row) => [String(row.id), Number(row.open)])),
      ),
    // Every tag in the workspace, for filters and suggestions.
    store
      .query(
        `SELECT DISTINCT ON (lower(t)) t AS tag FROM lux_records,
           jsonb_array_elements_text(coalesce(data->'tags','[]'::jsonb)) t
         WHERE owner=$1 AND kind='finding' ORDER BY lower(t),t LIMIT 200`,
        [store.owner],
      )
      .then((result) => result.rows.map((row) => String(row.tag))),
  ]);
  const projectNames = new Map(
    projects.map((project) => [project.id, project.name]),
  );
  const [{ total, unread, selected, page }] = listed.rows;
  const pageFindings = page as Finding[];
  const missingProjectIds = [
    ...new Set(pageFindings.map((f) => f.projectId)),
  ].filter((id) => !projectNames.has(id));
  const rootIds = [
    ...new Set(
      pageFindings.map((finding) => finding.duplicateOf || finding.id),
    ),
  ];
  // Related runs depend on related findings; the other reads are independent.
  const related = async () => {
    if (!rootIds.length) return { findings: [] as Finding[], runs: [] };
    const findings = (
      await store.query(
        `SELECT data FROM lux_records WHERE owner=$1 AND kind='finding'
         AND (id=ANY($2::uuid[]) OR data->>'duplicateOf'=ANY($2::text[]))`,
        [store.owner, rootIds],
      )
    ).rows.map(({ data }) => data as Finding);
    const runIds = [...new Set(findings.map((finding) => finding.runId))];
    const runs = runIds.length
      ? (
          await store.query(
            // Only fix checks decide a resolution.
            `SELECT ${resolutionRunSql} AS data FROM lux_records WHERE owner=$1 AND kind='run'
         AND (id=ANY($2::uuid[]) OR ${checkedFindingSql}=ANY($3::text[]))
         AND ${checkedFindingSql} IS NOT NULL`,
            [store.owner, runIds, rootIds],
          )
        ).rows.map(({ data }) => data as ResolutionRun)
      : [];
    return { findings, runs };
  };
  const [pageProjects, relatedRecords, recordingEvidence, repairs] =
    await Promise.all([
      missingProjectIds.length
        ? store.query(
            "SELECT data->>'id' id,data->>'name' name FROM lux_records WHERE owner=$1 AND kind='project' AND id=ANY($2::uuid[])",
            [store.owner, missingProjectIds],
          )
        : { rows: [] as { id: string; name: string }[] },
      related(),
      pageFindings.length
        ? store.query(
            "SELECT id::text FROM lux_records WHERE owner=$1 AND kind='evidence' AND id=ANY($2::uuid[]) AND (data#>>'{observation,hasRecording}')='true'",
            [
              store.owner,
              [...new Set(pageFindings.flatMap((f) => f.evidenceIds))],
            ],
          )
        : { rows: [] as { id: string }[] },
      findingRepairs(store, pageFindings),
    ]);
  for (const project of pageProjects.rows)
    projectNames.set(project.id, project.name);
  const relatedFindings = relatedRecords.findings;
  const resolved = findingResolutions(relatedFindings, relatedRecords.runs);
  const resolvedById = new Map(
    resolved.map((finding) => [finding.id, finding]),
  );
  const recorded = new Set(recordingEvidence.rows.map((r) => r.id));
  const observationCounts = new Map<string, number>();
  for (const finding of relatedFindings) {
    const root = finding.duplicateOf || finding.id;
    observationCounts.set(root, (observationCounts.get(root) || 0) + 1);
  }
  return {
    items: pageFindings.map((rawFinding) => {
      const finding = resolvedById.get(rawFinding.id) || rawFinding;
      return {
        ...presentFinding(finding, reader),
        repairProgress: repairProgress(
          repairs.get(finding.id),
          finding.fixRequest,
        ),
        hasRecording: finding.evidenceIds.some((id) => recorded.has(id)),
        projectName:
          projectNames.get(finding.projectId) || REMOVED_PROJECT_NAME,
        observationCount:
          observationCounts.get(finding.duplicateOf || finding.id) || 0,
        priority: finding.priority || "normal",
        queueState: finding.queueState || "triage",
      };
    }),
    page: query.page,
    pageSize: query.pageSize,
    total,
    unread,
    // Findings of a removed project count here, under no project.
    openCount: [...openCounts.values()].reduce((sum, open) => sum + open, 0),
    ...(query.selectedIds?.length ? { matchingSelectedIds: selected } : {}),
    workflow: states,
    projects: projects.map(({ id, name, origin }) => ({
      id,
      name,
      origin,
      openCount: openCounts.get(id) ?? 0,
    })),
    tags,
  };
}

// Call this after lockWorkspace. Company workspaces check their members in the
// transaction.
async function requireQueueMember(store: PostgresStore, userId: string) {
  if (
    userId === "lux" ||
    !isPersonOwner(store.owner) ||
    userId === findingUserId(store.owner)
  )
    return;
  const member = await store.query(
    "SELECT 1 FROM lux_finding_team_members WHERE owner=$1 AND user_id=$2",
    [store.owner, userId],
  );
  ensure(member.rowCount, "Finding not found.", 404);
}

// These make a change in the same transaction as the check of who makes it.
export const asQueueMember = <T>(
  store: PostgresStore,
  userId: string,
  change: () => Promise<T>,
) =>
  store.transaction(async () => {
    await lockWorkspace(store);
    await requireQueueMember(store, userId);
    return change();
  });
export const asQueueAdmin = <T>(
  store: PostgresStore,
  userId: string,
  change: () => Promise<T>,
) =>
  store.transaction(async () => {
    await lockWorkspace(store);
    await requireFindingTeamAdmin(store, userId);
    return change();
  });

export async function updateFindingQueue(
  store: PostgresStore,
  id: string,
  actor: string,
  raw: unknown,
) {
  const input = findingQueueUpdateSchema.parse(raw);
  return store.transaction(async () => {
    await lockWorkspace(store);
    await requireQueueMember(store, actor);
    const rawFinding = await store.get("finding", id);
    const { findings, runs } = await store.findingHistory(
      rawFinding.projectId,
      [rawFinding.duplicateOf || rawFinding.id],
    );
    const finding =
      findingResolutions(findings, runs).find((item) => item.id === id) ||
      rawFinding;
    const { states } = await getFindingWorkflow(store);
    const currentState = stateOf(finding, states);
    const nextState = input.state
      ? states.find((state: WorkflowState) => state.key === input.state)
      : currentState;
    ensure(nextState, "This state is not in the finding workflow.");
    const reason = input.reason?.trim();
    ensure(
      !(
        currentState.category !== "open" &&
        nextState.key !== currentState.key &&
        nextState.category !== "open"
      ),
      "Reopen a closed finding before you move it to another closed state.",
      409,
    );
    if (nextState.category === "canceled" && nextState.key !== currentState.key)
      ensure(
        reason,
        "Add a reason before you close this finding as invalid or duplicate.",
      );
    if (nextState.category === "done" && nextState.key !== currentState.key)
      ensure(
        ["confirmed", "suspected"].includes(finding.status) &&
          finding.resolution === "fixed",
        "Run a successful fix check before you move this finding to a done state.",
        409,
      );
    if (nextState.category === "open" && currentState.category !== "open")
      ensure(reason, "Add a reason before you reopen this finding.");
    const changes: Partial<Finding> = {};
    const deadline = snoozeDeadline(
      finding,
      input.snoozedUntil,
      nextState.category === "open",
    );
    if (deadline !== finding.snoozedUntil) changes.snoozedUntil = deadline;
    if (input.state) changes.queueState = nextState.key;
    if (input.priority) changes.priority = input.priority;
    if (input.assigneeId !== undefined) {
      if (input.assigneeId) {
        const member = await store.query(
          "SELECT 1 FROM lux_finding_team_members WHERE owner=$1 AND user_id=$2 UNION ALL SELECT 1 FROM lux_workspace_members WHERE owner=$1 AND actor=$3 AND revoked_at IS NULL",
          [
            store.owner,
            input.assigneeId,
            `${identityKind()}:${input.assigneeId}`,
          ],
        );
        ensure(
          input.assigneeId === findingUserId(store.owner) || member.rowCount,
          "Assign the finding to the workspace owner or a team member.",
          400,
        );
      }
      changes.assigneeId = input.assigneeId || undefined;
    }
    if (input.note !== undefined)
      changes.note = input.note?.trim() || undefined;
    if (input.tags && !sameFindingTags(input.tags, finding.tags))
      changes.tags = input.tags.length ? input.tags : undefined;
    if (input.state && nextState.key !== currentState.key)
      changes.notABugReason = isNotABugState(nextState) ? reason : undefined;
    if (input.state && nextState.category !== "open")
      changes.closeReason = reason;
    if (
      input.state &&
      nextState.category === "open" &&
      currentState.category !== "open"
    )
      changes.closeReason = undefined;
    const updated = await store.update("finding", id, changes);
    await changeSnooze(store, finding, updated, actor);
    // Activity stores the effective prior value, including queue defaults.
    const previous = (key: string) =>
      key === "queueState"
        ? currentState.key
        : key === "priority"
          ? finding.priority || "normal"
          : finding[key as keyof Finding];
    // Tags are only in changes when the set differs.
    const items = Object.entries(changes).filter(
      ([key, value]) => key === "tags" || previous(key) !== value,
    );
    // The state change row already carries these reasons.
    const activity = items.filter(
      ([key]) => key !== "notABugReason" && key !== "closeReason",
    );
    if (activity.length)
      await store.query(
        `INSERT INTO lux_finding_activity(owner,id,finding_id,actor_user_id,kind,from_value,to_value,reason)
         SELECT $1,change.id,$2,$3,change.kind,change.from_value,change.to_value,$4
         FROM unnest($5::uuid[],$6::text[],$7::jsonb[],$8::jsonb[]) AS change(id,kind,from_value,to_value)`,
        [
          store.owner,
          id,
          actor,
          reason || null,
          activity.map(() => randomUUID()),
          activity.map(([key]) => (key === "queueState" ? "state" : key)),
          activity.map(([key]) => JSON.stringify(previous(key) ?? null)),
          activity.map(([, value]) => JSON.stringify(value ?? null)),
        ],
      );
    const recipient =
      input.assigneeId === undefined ? finding.assigneeId : input.assigneeId;
    if (
      recipient &&
      recipient !== actor &&
      items.length &&
      !isFindingSnoozed(updated)
    ) {
      await store.query(
        `INSERT INTO lux_finding_notifications(owner,id,recipient_user_id,finding_id,actor_user_id,kind)
         VALUES($1,$2,$3,$4,$5,$6)`,
        [
          store.owner,
          randomUUID(),
          recipient,
          id,
          actor,
          input.assigneeId !== undefined ? "assigned" : "updated",
        ],
      );
      await store.query(
        `DELETE FROM lux_finding_notifications WHERE owner=$1 AND recipient_user_id=$2
         AND id NOT IN (SELECT id FROM lux_finding_notifications WHERE owner=$1 AND recipient_user_id=$2 ORDER BY created_at DESC LIMIT 100)`,
        [store.owner, recipient],
      );
    }
    return updated;
  });
}

// Check that the reader may open the finding first.
export async function findingQueueActivity(
  store: PostgresStore,
  findingId: string,
) {
  const result = await store.query(
    `SELECT a.id,a.actor_user_id AS "actorUserId",
       CASE WHEN a.actor_user_id=substring(a.owner from 7) THEN 'Workspace owner'
            WHEN a.actor_user_id='lux' THEN 'Lux'
            ELSE coalesce(m.email,a.actor_user_id) END AS actor,
       a.kind,a.from_value AS "fromValue",
       a.to_value AS "toValue",a.reason,a.created_at AS "createdAt"
     FROM lux_finding_activity a LEFT JOIN lux_finding_team_members m
       ON m.owner=a.owner AND m.user_id=a.actor_user_id
     WHERE a.owner=$1 AND a.finding_id=$2 ORDER BY a.created_at DESC LIMIT 100`,
    [store.owner, findingId],
  );
  return result.rows;
}

export async function findingNotifications(
  store: PostgresStore,
  userId: string,
) {
  const result = await store.query(
    `SELECT n.id,n.owner AS "workspaceOwner",n.finding_id AS "findingId",n.actor_user_id AS "actorUserId",n.kind,
       n.created_at AS "createdAt",n.read_at AS "readAt",f.data->>'title' AS title
     FROM lux_finding_notifications n JOIN lux_records f ON f.owner=n.owner AND f.kind='finding' AND f.id=n.finding_id
     WHERE n.recipient_user_id=$2
       AND NOT EXISTS(SELECT 1 FROM lux_openai_keys WHERE owner=$4 AND deleted_at IS NOT NULL)
       AND n.created_at<=now() AND coalesce(f.data->>'snoozedUntil','')<=$3 AND n.owner IN (
       SELECT $1::text UNION SELECT owner FROM lux_finding_team_members WHERE user_id=$2
     ) ORDER BY n.created_at DESC LIMIT 100`,
    [
      store.owner,
      userId,
      new Date().toISOString(),
      currentWorkspaceRequest()?.actor ?? store.owner,
    ],
  );
  return result.rows;
}

export async function markFindingNotificationsRead(
  store: PostgresStore,
  userId: string,
  ids: string[],
) {
  ensure(
    ids.length > 0 && ids.length <= 100,
    "Select up to 100 notifications.",
  );
  const result = await store.query(
    `UPDATE lux_finding_notifications SET read_at=now()
     WHERE owner=$1 AND recipient_user_id=$2 AND id=ANY($3::uuid[]) AND read_at IS NULL`,
    [store.owner, userId, ids],
  );
  return { read: result.rowCount || 0 };
}

export async function createFindingTeamInvite(
  store: PostgresStore,
  actor: string,
  raw: unknown,
  origin: string,
) {
  const input = findingTeamInviteSchema.parse(raw);
  const email = input.email.toLowerCase();
  ensure(email.length <= 320, "Use a valid email address.");
  return store.transaction(async () => {
    await lockWorkspace(store);
    await store.query(
      "UPDATE lux_finding_team_invites SET cancelled_at=now() WHERE owner=$1 AND accepted_at IS NULL AND cancelled_at IS NULL AND expires_at<=now()",
      [store.owner],
    );
    await store.query(
      "DELETE FROM lux_finding_team_invites WHERE owner=$1 AND ((cancelled_at IS NOT NULL AND cancelled_at<now()-interval '30 days') OR (accepted_at IS NOT NULL AND accepted_at<now()-interval '30 days'))",
      [store.owner],
    );
    const pendingCount = await store.query(
      `SELECT count(*)::int AS count FROM lux_finding_team_invites i WHERE i.owner=$1 AND i.accepted_at IS NULL AND i.cancelled_at IS NULL AND i.expires_at>now() AND ${FINDING_INVITER_ACTIVE}`,
      [store.owner],
    );
    ensure(
      pendingCount.rows[0]?.count < 100,
      "This queue has reached its pending invitation limit.",
      409,
    );
    const existing = await store.query(
      "SELECT 1 FROM lux_finding_team_members WHERE owner=$1 AND lower(email)=$2 LIMIT 1",
      [store.owner, email],
    );
    ensure(!existing.rowCount, "This person is already a team member.", 409);
    await store.query(
      "UPDATE lux_finding_team_invites SET cancelled_at=now() WHERE owner=$1 AND email=$2 AND accepted_at IS NULL AND cancelled_at IS NULL",
      [store.owner, email],
    );
    const token = randomBytes(32).toString("base64url");
    const id = randomUUID();
    await store.query(
      `INSERT INTO lux_finding_team_invites(owner,id,email,role,token_hash,created_by,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,now()+interval '7 days')`,
      [store.owner, id, email, input.role, digest(token), actor],
    );
    return {
      id,
      email,
      role: input.role,
      expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
      inviteUrl: `${origin}/finding-invite?token=${encodeURIComponent(token)}`,
      needsAccount: await inviteesNeedAccount(actor),
    };
  });
}

export async function acceptFindingTeamInvite(
  store: PostgresStore,
  userId: string,
  email: string,
  raw: unknown,
) {
  const token = findingTeamInviteAcceptSchema.parse(raw).token;
  const invite = (
    await store.query(
      `SELECT owner,email,role,created_by AS "createdBy",accepted_user_id AS "acceptedUserId",accepted_at AS "acceptedAt"
     FROM lux_finding_team_invites i WHERE token_hash=$1 AND cancelled_at IS NULL AND ${FINDING_QUEUE_ACTIVE}`,
      [digest(token)],
    )
  ).rows[0];
  ensure(invite, INVITATION_ENDED, 404);
  ensure(
    invite.email === email.trim().toLowerCase(),
    "Sign in with the email address that received this invitation.",
    403,
  );
  if (invite.acceptedAt) {
    ensure(
      invite.acceptedUserId === userId,
      "This invitation was already accepted by another account.",
      409,
    );
    return { joined: true, workspaceOwner: invite.owner };
  }
  ensure(await inviterAccountActive(invite.createdBy), INVITATION_ENDED, 404);
  const result = new PostgresStore(invite.owner, store.pool);
  await result.transaction(async () => {
    await lockWorkspace(result);
    const current = (
      await result.query(
        `SELECT i.email,i.role,i.accepted_user_id AS "acceptedUserId",i.accepted_at AS "acceptedAt",
           ${FINDING_INVITER_ACTIVE} AS "inviterActive"
         FROM lux_finding_team_invites i WHERE i.owner=$1 AND i.token_hash=$2
         AND i.cancelled_at IS NULL AND i.expires_at>now() AND ${FINDING_QUEUE_ACTIVE} FOR UPDATE`,
        [invite.owner, digest(token)],
      )
    ).rows[0];
    ensure(current, "This invitation expired or was already accepted.", 404);
    ensure(
      current.email === email.trim().toLowerCase(),
      "Sign in with the email address that received this invitation.",
      403,
    );
    if (current.acceptedAt) {
      ensure(
        current.acceptedUserId === userId,
        "This invitation was already accepted by another account.",
        409,
      );
      return;
    }
    ensure(current.inviterActive, INVITATION_ENDED, 404);
    await result.query(
      `INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,$3,$4)
       ON CONFLICT(owner,user_id) DO UPDATE SET email=EXCLUDED.email,role=EXCLUDED.role`,
      [invite.owner, userId, email.trim().toLowerCase(), current.role],
    );
    // Joining again with a lower role ends the right to invite.
    if (current.role !== "admin")
      await cancelInvitationsFrom(result, personOwner(userId), invite.owner);
    const accepted = await result.query(
      "UPDATE lux_finding_team_invites SET accepted_at=now(),accepted_user_id=$3 WHERE owner=$1 AND token_hash=$2 AND accepted_at IS NULL AND cancelled_at IS NULL AND expires_at>now() RETURNING id",
      [invite.owner, digest(token), userId],
    );
    ensure(
      accepted.rowCount,
      "This invitation expired or was already accepted.",
      404,
    );
  });
  return { joined: true, workspaceOwner: invite.owner };
}

export async function findingWorkspaces(
  store: PostgresStore,
  userId: string,
  email?: string,
) {
  const read = async () =>
    (
      await store.query(
        `SELECT w.owner,w.role,lux_workspace_slug(w.owner) AS slug,n.name,w.current
         FROM (
           SELECT $1::text AS owner,'admin'::text AS role,true AS current
           UNION SELECT owner,role,false AS current FROM lux_finding_team_members WHERE user_id=$2
         ) w LEFT JOIN lux_finding_workspaces n ON n.owner=w.owner ORDER BY w.current DESC,w.owner`,
        [store.owner, userId],
      )
    ).rows;
  let rows = await read();
  // Only the first visit has a name to save. Later visits must not take the
  // account lock or add an audit entry.
  if (email && rows.some((row) => row.current && !row.name)) {
    const name = `${email.split("@")[0]}'s queue`.slice(0, 80);
    await store.query(
      "INSERT INTO lux_finding_workspaces(owner,name) VALUES($1,$2) ON CONFLICT(owner) DO NOTHING",
      [store.owner, name],
    );
    rows = await read();
  }
  return rows.map((row) => ({
    ...row,
    name: row.name ?? "Shared finding queue",
  }));
}

export async function requireFindingWorkspace(
  store: PostgresStore,
  userOwner: string,
  workspaceOwner: string | null,
  userId: string,
  _access?: { owner: string },
) {
  const owner = workspaceOwner || userOwner;
  if (currentWorkspaceRequest()?.company) {
    ensure(
      owner === store.owner,
      "Select the workspace before accessing its findings.",
      403,
    );
    await requireWorkspaceGrant(store);
    return store;
  }
  ensure(
    owner === userOwner || isPersonOwner(owner),
    "Finding workspace not found.",
    404,
  );
  if (owner !== userOwner) {
    const member = await store.query(
      "SELECT role FROM lux_finding_team_members WHERE owner=$1 AND user_id=$2",
      [owner, userId],
    );
    ensure(
      member.rowCount,
      "You do not have access to this finding queue.",
      403,
    );
  }
  return new PostgresStore(owner, store.pool);
}

export async function storeForFindingMember(
  store: PostgresStore,
  userOwner: string,
  userId: string,
  findingId: string,
  // The caller reads the finding first, which also refuses a missing one.
  { readsFinding = false }: { readsFinding?: boolean } = {},
) {
  if (currentWorkspaceRequest()?.company) {
    if (!readsFinding) await store.get("finding", findingId);
    return store;
  }
  const result = await store.query(
    // Name the owners to search. Without them, Postgres reads every customer's
    // findings.
    `SELECT r.owner FROM lux_records r WHERE r.kind='finding' AND r.id=$1 AND r.owner IN (
       SELECT $2::text UNION SELECT owner FROM lux_finding_team_members WHERE user_id=$3)`,
    [z.string().uuid().parse(findingId), userOwner, userId],
  );
  ensure(result.rows[0], "Finding not found.", 404);
  // A chat request may already hold this workspace's transaction lock.
  const owner = result.rows[0].owner;
  return owner === store.owner ? store : new PostgresStore(owner, store.pool);
}

export async function requireFindingTeamAdmin(
  store: PostgresStore,
  userId: string,
) {
  if (currentWorkspaceRequest()?.company) {
    await requireWorkspaceGrant(store);
    ensure(
      currentWorkspaceRequest()?.role === "admin",
      "Workspace administrator access is required.",
      403,
    );
    return;
  }
  if (findingUserId(store.owner) === userId) return;
  const result = await store.query(
    "SELECT role FROM lux_finding_team_members WHERE owner=$1 AND user_id=$2",
    [store.owner, userId],
  );
  ensure(
    result.rows[0]?.role === "admin",
    "Workspace owner access is required for team settings.",
    403,
  );
}

export async function findingTeam(store: PostgresStore) {
  if (currentWorkspaceRequest()?.company) {
    const workspace = (
      await store.query(
        "SELECT owner_actor FROM lux_workspaces WHERE owner=$1",
        [store.owner],
      )
    ).rows[0];
    const members = await store.query(
      `SELECT substring(actor from 7) AS "userId",coalesce(email,'') AS email,
      CASE WHEN actor=$2 THEN 'owner' ELSE role END AS role,created_at AS "createdAt"
      FROM lux_workspace_members WHERE owner=$1 AND revoked_at IS NULL ORDER BY created_at,id LIMIT 500`,
      [store.owner, workspace.owner_actor],
    );
    return {
      owner: findingUserId(workspace.owner_actor),
      members: members.rows,
      invitations: [],
    };
  }
  const [members, invites] = await Promise.all([
    store.query(
      'SELECT user_id AS "userId",email,role,created_at AS "createdAt" FROM lux_finding_team_members WHERE owner=$1 ORDER BY created_at',
      [store.owner],
    ),
    store.query(
      `SELECT id,email,role,created_by AS "createdBy",created_at AS "createdAt",expires_at AS "expiresAt" FROM lux_finding_team_invites i WHERE owner=$1 AND accepted_at IS NULL AND cancelled_at IS NULL AND expires_at>now() AND ${FINDING_INVITER_ACTIVE} ORDER BY created_at DESC`,
      [store.owner],
    ),
  ]);
  return {
    owner: findingUserId(store.owner),
    members: [
      {
        userId: findingUserId(store.owner),
        email: "",
        role: "owner",
        createdAt: null,
      },
      ...members.rows,
    ],
    invitations: invites.rows,
  };
}

// Ask before taking a workspace lock, and once for a person in many queues.
export async function memberAddresses(userId: string) {
  const [known, verified] = await Promise.all([
    personAddresses(personOwner(userId)),
    verifiedAddress(personOwner(userId)),
  ]);
  return { known, verified };
}

export async function removeFindingTeamMember(
  store: PostgresStore,
  userId: string,
  actor: string,
  addresses?: Awaited<ReturnType<typeof memberAddresses>>,
) {
  ensure(
    userId !== findingUserId(store.owner),
    "The workspace owner cannot leave its own queue.",
    409,
  );
  const { known, verified } = addresses ?? (await memberAddresses(userId));
  await store.transaction(async () => {
    await lockWorkspace(store);
    if (actor !== userId && actor !== "lux")
      await requireFindingTeamAdmin(store, actor);
    const result = await store.query(
      "DELETE FROM lux_finding_team_members WHERE owner=$1 AND user_id=$2 RETURNING email",
      [store.owner, userId],
    );
    ensure(result.rowCount, "Team member not found.", 404);
    // They verified the first address when they joined.
    await removeRecipientAddresses(
      store,
      [result.rows[0].email, verified].filter(Boolean),
    );
    await cancelInvitationsFrom(store, personOwner(userId), store.owner);
    await cancelInvitationsTo(store, personOwner(userId), known, store.owner);
    await clearFormerMember(store, userId, actor);
  });
  return { removed: true };
}

// Takes back the notifications and assignments a former member still had.
async function clearFormerMember(
  store: PostgresStore,
  userId: string,
  actor: string,
) {
  await store.query(
    "DELETE FROM lux_finding_notifications WHERE owner=$1 AND recipient_user_id=$2",
    [store.owner, userId],
  );
  await store.query(
    `WITH unassigned AS (
       UPDATE lux_records
       SET data=jsonb_strip_nulls(data || '{"assigneeId":null}'::jsonb || jsonb_build_object('updatedAt',$3::text))
       WHERE owner=$1 AND kind='finding' AND data->>'assigneeId'=$2
       RETURNING id
     )
     INSERT INTO lux_finding_activity(owner,id,finding_id,actor_user_id,kind,from_value,to_value,reason)
     SELECT $1,gen_random_uuid(),id,$4,'assignee',to_jsonb($2::text),'null'::jsonb,'Team member removed from queue'
     FROM unassigned`,
    [store.owner, userId, new Date().toISOString(), actor],
  );
}

// Ends everyone's access to a queue whose owner was removed from a self-hosted
// server. The findings stay.
export async function closeFindingQueue(store: PostgresStore, actor: string) {
  await store.transaction(async () => {
    await lockWorkspace(store);
    if (!(await isPersonRemoved(store))) return;
    const members = await store.query(
      "DELETE FROM lux_finding_team_members WHERE owner=$1 RETURNING user_id",
      [store.owner],
    );
    await store.query(
      "UPDATE lux_finding_team_invites SET cancelled_at=now() WHERE owner=$1 AND accepted_at IS NULL AND cancelled_at IS NULL",
      [store.owner],
    );
    await removeAllRecipients(store);
    for (const { user_id: userId } of members.rows)
      await clearFormerMember(store, userId, actor);
  });
}

// Takes a person out of every queue they joined.
export async function leaveFindingQueues(
  store: PostgresStore,
  userId: string,
  actor: string,
) {
  const queues = await store.query(
    "SELECT owner FROM lux_finding_team_members WHERE user_id=$1 ORDER BY owner",
    [userId],
  );
  if (!queues.rowCount) return;
  const addresses = await memberAddresses(userId);
  let failure: Error | undefined;
  for (const { owner } of queues.rows)
    try {
      await removeFindingTeamMember(
        new PostgresStore(owner, store.pool),
        userId,
        actor,
        addresses,
      );
    } catch (error) {
      // Someone else removed them first.
      if (!notFound(error)) failure ??= error as Error;
    }
  // The other queues are finished before a failure is reported.
  if (failure) throw failure;
}

export async function cancelFindingTeamInvite(
  store: PostgresStore,
  inviteId: string,
) {
  const result = await store.query(
    "UPDATE lux_finding_team_invites SET cancelled_at=now() WHERE owner=$1 AND id=$2 AND accepted_at IS NULL AND cancelled_at IS NULL RETURNING id",
    [store.owner, z.string().uuid().parse(inviteId)],
  );
  ensure(result.rowCount, "Invitation not found.", 404);
  return { cancelled: true };
}

export const findingUserId = memberId;

export function notFound(error: unknown) {
  return error instanceof UserError && error.status === 404;
}
