import { AdmissionCapacityError } from "./admission-errors.ts";
import type { PostgresStore } from "./postgres.ts";
import { database } from "./postgres.ts";
import { ensure } from "./domain.ts";
import { projectLimitsInput } from "./workspace-billing-inputs.ts";
import { projectCosts } from "./costs.ts";
import { settingRevision } from "./setting-revisions.ts";
import { queueCostAlert } from "./outgoing-webhook.ts";
import { eachOwnerTogether } from "./settled.ts";
import type {
  ProjectUsage,
  WorkspaceUsage,
} from "./workspace-billing-inputs.ts";
// The reservations r that count toward a project's limits. Without this, each
// start adds up every run the project ever had.
const openOrThisMonth =
  "(r.settled_at IS NULL OR r.month=date_trunc('month',now() AT TIME ZONE 'UTC')::date)";
export async function projectLimits(store: PostgresStore, projectId: string) {
  const row = (
    await store.query(
      "SELECT monthly_cents,concurrent_runs,threshold_cents,alerted_month::text AS alerted_month FROM lux_project_limits WHERE owner=$1 AND project_id=$2",
      [store.owner, projectId],
    )
  ).rows[0];
  return {
    limits: projectLimitsInput.parse({
      monthlyCents: row?.monthly_cents ?? null,
      concurrentRuns: row?.concurrent_runs ?? null,
      thresholdCents: row?.threshold_cents ?? null,
    }),
    alertedMonth: row?.alerted_month || null,
  };
}
export async function requireProjectAllowance(
  store: PostgresStore,
  projectId: string,
  cents: number,
) {
  const { limits } = await projectLimits(store, projectId);
  if (limits.monthlyCents === null && limits.concurrentRuns === null) return;
  const row = (
    await store.query(
      `SELECT COALESCE(sum(COALESCE(r.charged_cents,r.reserved_cents)) FILTER(WHERE r.month=date_trunc('month',now() AT TIME ZONE 'UTC')::date),0)::int AS cents,count(*) FILTER(WHERE r.settled_at IS NULL)::int AS active FROM lux_reservations r JOIN lux_run_attribution a ON a.owner=r.owner AND a.run_id=r.run_id WHERE r.owner=$1 AND a.project_id=$2 AND ${openOrThisMonth}`,
      [store.owner, projectId],
    )
  ).rows[0];
  if (limits.concurrentRuns !== null && row.active >= limits.concurrentRuns)
    throw new AdmissionCapacityError(
      "project_capacity",
      "This project's concurrent run limit is reached.",
    );
  ensure(
    limits.monthlyCents === null || row.cents + cents <= limits.monthlyCents,
    "This run's cost limit is more than the rest of this project's monthly spending limit.",
    409,
  );
}
export async function workspaceProjectUsage(
  store: PostgresStore,
  cursor?: string,
  limit = 20,
): Promise<WorkspaceUsage> {
  const selected = (
    await store.query(
      `WITH ids AS (SELECT id::text AS id,data->>'name' AS name FROM lux_records WHERE owner=$1 AND kind='project' UNION SELECT project_id AS id,project_name AS name FROM lux_run_attribution WHERE owner=$1 UNION SELECT project_id AS id,NULL AS name FROM lux_project_limits WHERE owner=$1) SELECT id,EXISTS(SELECT 1 FROM lux_records p WHERE p.owner=$1 AND p.kind='project' AND p.id::text=ids.id) AS editable,COALESCE((SELECT p.data->>'name' FROM lux_records p WHERE p.owner=$1 AND p.kind='project' AND p.id::text=ids.id),max(name),'Deleted project') AS name FROM ids WHERE ($2::text IS NULL OR id>$2) GROUP BY id ORDER BY id LIMIT $3`,
      [store.owner, cursor || null, limit + 1],
    )
  ).rows;
  const page = selected.slice(0, limit),
    ids = page.map((row) => row.id as string);
  const [costs, usage, settings] = await Promise.all([
    projectCosts(store, ids),
    store.query(
      `SELECT a.project_id,COALESCE(sum(r.charged_cents) FILTER(WHERE r.month=date_trunc('month',now() AT TIME ZONE 'UTC')::date),0)::int AS used,COALESCE(sum(r.reserved_cents) FILTER(WHERE r.settled_at IS NULL AND r.month=date_trunc('month',now() AT TIME ZONE 'UTC')::date),0)::int AS reserved,count(*) FILTER(WHERE r.settled_at IS NULL)::int AS active FROM lux_reservations r JOIN lux_run_attribution a ON a.owner=r.owner AND a.run_id=r.run_id WHERE r.owner=$1 AND a.project_id=ANY($2::text[]) AND ${openOrThisMonth} GROUP BY a.project_id`,
      [store.owner, ids],
    ),
    store.query(
      "SELECT * FROM lux_project_limits WHERE owner=$1 AND project_id=ANY($2::text[])",
      [store.owner, ids],
    ),
  ]);
  const projects: ProjectUsage[] = page.map((row) => {
    const numbers = usage.rows.find((item) => item.project_id === row.id),
      cost = costs.projects.find((item) => item.projectId === row.id),
      setting = settings.rows.find((item) => item.project_id === row.id);
    const limits = projectLimitsInput.parse({
      monthlyCents: setting?.monthly_cents ?? null,
      concurrentRuns: setting?.concurrent_runs ?? null,
      thresholdCents: setting?.threshold_cents ?? null,
    });
    return {
      projectId: row.id,
      editable: row.editable,
      name: row.name,
      usedCents: numbers?.used || 0,
      reservedCents: numbers?.reserved || 0,
      activeRuns: numbers?.active || 0,
      incomplete: !!cost?.incomplete,
      estimatedMicros: cost
        ? cost.modelEstimatedMicros +
          cost.workerEstimatedMicros +
          cost.sandboxEstimatedMicros
        : 0,
      limits,
      revision: settingRevision(limits),
      alertedMonth: setting?.alerted_month
        ? new Date(setting.alerted_month).toISOString().slice(0, 7)
        : null,
    };
  });
  return {
    month: costs.month,
    projects,
    nextCursor: selected.length > limit ? page.at(-1)!.id : null,
  };
}
export async function checkProjectCostAlerts(
  limit = 3,
  deadline = Date.now() + 5000,
) {
  const rows = (
    await database().query(
      "SELECT owner,project_id FROM lux_project_limits WHERE threshold_cents IS NOT NULL AND alerted_month IS DISTINCT FROM date_trunc('month',now() AT TIME ZONE 'UTC')::date AND (checked_at IS NULL OR checked_at<now()-interval '5 minutes') ORDER BY checked_at NULLS FIRST,owner,project_id LIMIT $1",
      [limit],
    )
  ).rows;
  const { PostgresStore } = await import("./postgres.ts");
  const check = async (row: { owner: string; project_id: string }) => {
    const store = new PostgresStore(row.owner);
    await store.transaction(async () => {
      const current = (
        await store.query(
          "SELECT * FROM lux_project_limits WHERE owner=$1 AND project_id=$2 FOR UPDATE",
          [store.owner, row.project_id],
        )
      ).rows[0];
      if (!current?.threshold_cents) return;
      const totals = await projectCosts(store, [row.project_id]);
      if (
        current.alerted_month &&
        new Date(current.alerted_month).toISOString().slice(0, 7) ===
          totals.month
      )
        return;
      const cost = totals.projects[0];
      const micros = cost
        ? cost.modelEstimatedMicros +
          cost.workerEstimatedMicros +
          cost.sandboxEstimatedMicros
        : 0;
      if (micros >= current.threshold_cents * 10000) {
        await queueCostAlert(
          store,
          totals.month,
          current.threshold_cents,
          micros,
          { id: row.project_id, name: cost?.name || "Project" },
        );
        await store.query(
          "UPDATE lux_project_limits SET alerted_month=date_trunc('month',now() AT TIME ZONE 'UTC')::date,checked_at=now() WHERE owner=$1 AND project_id=$2",
          [store.owner, row.project_id],
        );
      } else
        await store.query(
          "UPDATE lux_project_limits SET checked_at=now() WHERE owner=$1 AND project_id=$2",
          [store.owner, row.project_id],
        );
    });
  };
  await eachOwnerTogether<{ owner: string; project_id: string }>(
    rows,
    deadline,
    check,
  );
}
