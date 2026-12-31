import { historyTypes, historyStates, historyResults } from "./run-history.ts";
import { currentModel } from "./models.ts";
import { newBugFindingSql, repeatBugFindingSql } from "./bug-suggestions.ts";
import { agentSorts, agentStatuses } from "./agent-order.ts";
import {
  agentListGroupSql,
  agentListGroups,
  runOutcomeSql,
  runOutcomes,
  statusRunSql,
} from "./agent-status.ts";
import { createHash } from "node:crypto";
import * as z from "zod";
import { ACTIVE, ensure } from "./domain.ts";
import type { Run } from "./domain.ts";
import { regressionOutcome } from "./regression-result.ts";
import type { PostgresStore } from "./postgres.ts";

export const historyQuerySchema = z
  .object({
    kind: z.enum(["run", "finding", "project", "agent"]),
    workspaceOwner: z.string().max(200).optional(),
    pageSize: z.number().int().min(1).max(100).default(50),
    cursor: z.string().max(1000).optional(),
    projectId: z.string().uuid().optional(),
    agentId: z.string().uuid().optional(),
    agentSort: z.enum(agentSorts).optional(),
    agentStatus: z.enum(agentStatuses).optional(),
    // Order agents by status group first; the page reports each group's size.
    agentGroup: z.enum(["status"]).optional(),
    search: z.string().trim().max(200).default(""),
    name: z.string().trim().min(1).max(200).optional(),
    rootId: z.string().uuid().optional(),
    rootsOnly: z.boolean().default(false),
    status: z
      .enum([
        "confirmed",
        "suspected",
        "duplicate",
        "unresolved",
        "rejected",
        "verifying",
      ])
      .optional(),
    activeOnly: z.boolean().default(false),
    // Keep only runs with one of these results: see runOutcome.
    runType: z.enum(historyTypes).optional(),
    runState: z.enum(historyStates).optional(),
    runResult: z.enum(historyResults).optional(),
    startedFrom: z.iso.datetime().optional(),
    startedBefore: z.iso.datetime().optional(),
    runOutcomes: z.array(z.enum(runOutcomes)).min(1).max(5).optional(),
  })
  .strict();
const sequence = z
  .string()
  .regex(/^\d{1,19}$/)
  .refine((value) => BigInt(value) <= 9223372036854775807n);
const positionSchema = z
  .object({
    before: sequence,
    ceiling: sequence,
    query: z.string().length(64),
    direction: z.enum(["older", "newer"]).default("older"),
  })
  .strict();
export const historyPageByteLimit = 384 * 1024;
export const workspaceByteLimit = 2 * 1024 * 1024;
export interface HistoryRow {
  position: string;
  data: Record<string, unknown>;
}

export function historySelection(owner: string, raw: unknown) {
  const input = historyQuerySchema.parse(raw);
  ensure(
    !input.agentId || input.kind === "run",
    "Agent filtering applies to runs.",
  );
  ensure(
    !input.activeOnly || input.kind === "run",
    "Active filtering applies to runs.",
  );
  ensure(
    !input.runOutcomes || input.kind === "run",
    "Result filtering applies to runs.",
  );
  ensure(
    !(input.rootId || input.rootsOnly || input.status) ||
      input.kind === "finding",
    "Finding filters apply to findings.",
  );
  ensure(
    !input.name || ["agent", "project"].includes(input.kind),
    "Name filtering applies to projects and agents.",
  );
  ensure(
    !(input.agentSort || input.agentStatus || input.agentGroup) ||
      input.kind === "agent",
    "Agent organization filters apply to agents.",
  );
  const parts: unknown[] = [owner, input.kind, input.projectId, input.agentId];
  // Preserve cursors issued before optional search filters were introduced.
  if (
    input.search ||
    input.name ||
    input.rootId ||
    input.rootsOnly ||
    input.status ||
    input.activeOnly
  )
    parts.push(
      input.search,
      input.name,
      input.rootId,
      input.rootsOnly,
      input.status,
      input.activeOnly,
    );
  if (input.agentSort || input.agentStatus || input.agentGroup)
    parts.push({
      agentSort: input.agentSort,
      agentStatus: input.agentStatus,
      agentGroup: input.agentGroup,
    });
  const { runType, runState, runResult, startedFrom, startedBefore } = input;
  if (runType || runState || runResult || startedFrom || startedBefore) {
    ensure(input.kind === "run", "Run filters apply to runs.");
    parts.push({ runType, runState, runResult, startedFrom, startedBefore });
  }
  if (input.runOutcomes)
    parts.push({ runOutcomes: [...new Set(input.runOutcomes)].sort() });
  const query = createHash("sha256")
    .update(JSON.stringify(parts))
    .digest("hex");
  let position: z.infer<typeof positionSchema> | undefined;
  if (input.cursor) {
    try {
      position = positionSchema.parse(
        JSON.parse(Buffer.from(input.cursor, "base64url").toString()),
      );
    } catch {
      ensure(false, "History cursor is invalid.");
    }
    ensure(
      position.query === query,
      "History cursor belongs to a different query.",
    );
  }
  return { input, query, position };
}
export function historyPage(
  rows: HistoryRow[],
  selection: ReturnType<typeof historySelection>,
  ceiling: string,
) {
  const selected: HistoryRow[] = [];
  let bytes = 0;
  for (const row of rows.slice(0, selection.input.pageSize)) {
    const size = Buffer.byteLength(JSON.stringify(row.data));
    if (bytes + size > historyPageByteLimit) break;
    bytes += size;
    selected.push(row);
  }
  ensure(
    !rows.length || selected.length > 0,
    "This record exceeds the history page limit. Open it by ID.",
    413,
  );
  const newer = selection.position?.direction === "newer";
  if (newer) selected.reverse();
  const cursor = (row: HistoryRow | undefined, direction: "older" | "newer") =>
    row
      ? Buffer.from(
          JSON.stringify({
            before: row.position,
            ceiling,
            query: selection.query,
            direction,
          }),
        ).toString("base64url")
      : null;
  const more = rows.length > selected.length;
  return {
    nextCursor: (newer ? Boolean(selection.position) : more)
      ? cursor(selected.at(-1), "older")
      : null,
    previousCursor: (newer ? more : Boolean(selection.position))
      ? cursor(selected[0], "newer")
      : null,
    items: selected.map((row) => row.data),
  };
}
export function historyRunSummary(run: Run, newBugs = 0, repeatBugs = 0) {
  return {
    id: run.id,
    agentId: run.agentId,
    state: run.state,
    stopReason: run.stopReason,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    actions: run.actions,
    projectId: run.snapshot.project.id,
    projectName: run.snapshot.project.name,
    agentName: run.snapshot.agent.name,
    completedAt: run.completedAt,
    uncertainWrite: run.uncertainWrite,
    fixCheck: run.nativeCheck || run.fixCheck,
    fixResult: run.fixResult,
    repairFindingId: run.repair?.findingId,
    repairResult: run.repairResult,
    budgetPauseCents: run.budgetPause?.maxCostCents,
    newBugs,
    repeatBugs,
    ...(run.snapshot.agent.nativeRegression || run.snapshot.agent.regression
      ? {
          regression: (run.snapshot.agent.nativeRegression ||
            run.snapshot.agent.regression)!.findingId,
          regressionResult: regressionOutcome(run),
        }
      : {}),
  };
}
// A saved run is large. Adding '{}' unpacks it once, not once for each field.
const unpackedRun = "r.data||'{}'::jsonb AS data";
// Ordinary scans have no linked finding. Skip the index lookup for those rows.
const findingTitle = `CASE WHEN h.data ?| ARRAY['repair','nativeCheck','fixCheck'] THEN (SELECT f.data->>'title' FROM lux_records f
  WHERE f.owner=h.owner AND f.kind='finding' AND f.id=COALESCE(
    h.data#>>'{repair,findingId}',h.data#>>'{nativeCheck,findingId}',h.data#>>'{fixCheck,findingId}')::uuid) END`;
const runSummary = `jsonb_strip_nulls(jsonb_build_object(
  'id',h.data->'id','agentId',h.data->'agentId','state',h.data->'state',
  'stopReason',h.data->'stopReason','createdAt',h.data->'createdAt','updatedAt',h.data->'updatedAt',
  'actions',h.data->'actions','projectId',h.data#>'{snapshot,project,id}',
  'projectName',h.data#>'{snapshot,project,name}',
  'agentName',h.data#>'{snapshot,agent,name}','findingTitle',${findingTitle},
  'completedAt',h.data->'completedAt','uncertainWrite',h.data->'uncertainWrite',
  'fixCheck',COALESCE(h.data->'nativeCheck',h.data->'fixCheck'),'fixResult',h.data->'fixResult',
  'repairFindingId',h.data#>'{repair,findingId}','repairResult',h.data->'repairResult',
  'budgetPauseCents',h.data#>'{budgetPause,maxCostCents}',
  'newBugs',(SELECT count(*)::int FROM lux_records f WHERE f.owner=h.owner AND f.kind='finding' AND f.data->>'runId'=h.id::text AND ${newBugFindingSql("f.data")}),
  'repeatBugs',(SELECT count(*)::int FROM lux_records f WHERE f.owner=h.owner AND f.kind='finding' AND f.data->>'runId'=h.id::text AND ${repeatBugFindingSql("f.data")}),
  'regression',COALESCE(h.data#>'{snapshot,agent,nativeRegression,findingId}',h.data#>'{snapshot,agent,regression,findingId}')))`;
// The run found a new bug or hit a known one again: see runOutcome.
const bugSeenSql = (run: string) =>
  `EXISTS (SELECT 1 FROM lux_records f WHERE f.owner=${run}.owner AND f.kind='finding' AND f.data->>'runId'=${run}.id::text AND (${newBugFindingSql("f.data")} OR ${repeatBugFindingSql("f.data")}))`;
const findingSummary = `jsonb_strip_nulls(jsonb_build_object(
  'id',h.data->'id','runId',h.data->'runId','projectId',h.data->'projectId',
  'title',h.data->'title','surface',h.data->'surface','status',h.data->'status',
  'createdAt',h.data->'createdAt','observedAt',h.data->'observedAt',
  'verifiedAt',h.data->'verifiedAt','duplicateOf',h.data->'duplicateOf',
  'duplicateReason',h.data->'duplicateReason','regressionOf',h.data->'regressionOf',
  'resolution',h.data->'resolution','fixRunId',h.data->'fixRunId','fixedAt',h.data->'fixedAt',
  'newBug',${newBugFindingSql("h.data")}))`;
const decorateRun = (data: Record<string, unknown>) =>
  data.regression
    ? // SAFETY: data is a Postgres JSON row with Run-shaped fields; cast for regressionOutcome
      { ...data, regressionResult: regressionOutcome(data as unknown as Run) }
    : data;

// Each traversal has an insertion watermark. Pages have bounded rows and bytes;
// new records appear after refreshing the first page rather than shifting history.
export async function workspaceHistory(
  store: PostgresStore,
  raw: unknown,
  options: { includeRelated?: boolean } = {},
) {
  const selection = historySelection(store.owner, raw),
    { input, position } = selection;
  // A first page reads its watermark in the same query; later pages reuse it.
  const ceilingSql =
    "COALESCE($3::bigint,(SELECT max(sequence) FROM lux_records WHERE owner=$1 AND kind=$2),0)";
  const agentOrders = {
    custom:
      "COALESCE((h.data->>'listOrder')::numeric,0) DESC,h.data->>'createdAt' ASC,h.id ASC",
    newest: "h.data->>'createdAt' ASC,h.id ASC",
    oldest: "h.data->>'createdAt' DESC,h.id DESC",
    name: "lower(h.data->>'name') COLLATE \"C\" DESC,h.data->>'createdAt' ASC,h.id ASC",
  };
  const grouped = input.kind === "agent" && input.agentGroup === "status";
  const sorted =
    input.kind === "agent" && (input.agentSort || (grouped && "custom"));
  const prefix = !sorted
    ? ""
    : grouped
      ? `WITH ordered_agents AS (SELECT h.owner,h.kind,h.id,h.data||jsonb_build_object('listGroup',g.grp) AS data,
        row_number() OVER (ORDER BY array_position(ARRAY['${agentListGroups.join("','")}']::text[],g.grp) DESC,${agentOrders[sorted]}) AS sequence
        FROM lux_records h
        LEFT JOIN LATERAL (SELECT r.id,r.owner,${unpackedRun} FROM lux_records r WHERE r.owner=h.owner AND r.kind='run' AND r.data->>'agentId'=h.id::text AND ${statusRunSql("r")} ORDER BY r.sequence DESC LIMIT 1) lr ON true
        CROSS JOIN LATERAL (SELECT ${runOutcomeSql("lr", bugSeenSql("lr"))} AS outcome) o
        CROSS JOIN LATERAL (SELECT ${agentListGroupSql("h", "o.outcome")} AS grp) g
        WHERE h.owner=$1 AND h.kind='agent' AND h.sequence<=${ceilingSql}) `
      : `WITH ordered_agents AS (SELECT h.owner,h.kind,h.id,h.data,row_number() OVER (ORDER BY ${agentOrders[sorted]}) AS sequence FROM lux_records h WHERE h.owner=$1 AND h.kind='agent' AND h.sequence<=${ceilingSql}) `;
  // Runs are found and ordered by their saved row, so that the indexes on it
  // still apply, then unpacked one at a time. OFFSET 0 keeps the two apart.
  const row = input.kind === "run" ? "r" : "h";
  const source = sorted
    ? "ordered_agents h"
    : input.kind === "run"
      ? `lux_records r CROSS JOIN LATERAL (SELECT r.owner,r.kind,r.id,${unpackedRun} OFFSET 0) h`
      : "lux_records h";
  // Mirror historyType and historyResult before applying the page limit.
  const typeSql = `CASE WHEN h.data#>>'{repair,findingId}' IS NOT NULL THEN 'Fix'
    WHEN COALESCE(h.data->'nativeCheck',h.data->'fixCheck',h.data#>'{snapshot,agent,nativeRegression}',h.data#>'{snapshot,agent,regression}') IS NOT NULL THEN 'Verify'
    ELSE 'Scan' END`;
  const resultSql = `CASE (${typeSql})
    WHEN 'Scan' THEN CASE WHEN ${bugSeenSql("h")} THEN 'Bugs found' WHEN h.data->>'state'='completed' THEN 'No bugs found' END
    WHEN 'Fix' THEN CASE WHEN h.data#>>'{repairResult,number}' IS NOT NULL THEN 'PR opened' WHEN h.data->>'state'='completed' THEN 'Inconclusive' END
    ELSE CASE WHEN h.data->>'state'='completed' THEN CASE
      WHEN h.data->>'uncertainWrite'='true' THEN 'Inconclusive'
      WHEN h.data#>>'{fixResult,status}'='fixed' THEN 'Fix verified'
      WHEN h.data#>>'{fixResult,status}'='still_failing' THEN 'Bug still present'
      ELSE 'Inconclusive' END END END`;
  // An ID matches from eight characters on, or "add" would find random records.
  const matching = `${row}.owner=$1 AND ${row}.kind=$2 AND ${row}.sequence<=${ceilingSql}
    AND ($5::text IS NULL OR CASE WHEN ${row}.kind='run' THEN ${row}.data#>>'{snapshot,project,id}' WHEN ${row}.kind='project' THEN ${row}.id::text ELSE ${row}.data->>'projectId' END=$5)
    AND ($6::text IS NULL OR ${row}.data->>'agentId'=$6)
    AND ($8='' OR strpos(lower(concat_ws(' ',CASE WHEN length($8)>=8 THEN h.id::text END,h.data->>'name',h.data->>'task',h.data->>'title',h.data->>'surface',h.data->>'state',h.data->>'stopReason',h.data#>>'{snapshot,agent,name}',h.data->>'origin'${input.kind === "run" ? `,${findingTitle}` : ""})),lower($8))>0)
    AND ($9::text IS NULL OR h.id::text=$9 OR h.data->>'duplicateOf'=$9)
    AND (NOT $10::boolean OR h.data->>'duplicateOf' IS NULL)
    AND ($11::text IS NULL OR h.data->>'status'=$11)
    AND (NOT $12::boolean OR (${row}.data->>'state'=ANY($13::text[]) AND NOT(h.data->>'state'='blocked' AND h.data->>'completedAt' IS NOT NULL)))
    AND ($14::text IS NULL OR lower(h.data->>'name')=lower($14))
    AND ($16::text IS NULL OR $16='all' OR (h.data->>'archivedAt' IS NOT NULL)=($16='archived'))
    AND ($17::text[] IS NULL OR (${runOutcomeSql("h", bugSeenSql("h"))})=ANY($17::text[]))
    AND ($18::text IS NULL OR (${typeSql})=$18)
    AND ($19::text IS NULL OR h.data->>'state'=$19)
    AND ($20::text IS NULL OR (${resultSql})=$20)
    AND ($21::timestamptz IS NULL OR (h.data->>'createdAt')::timestamptz >= $21)
    AND ($22::timestamptz IS NULL OR (h.data->>'createdAt')::timestamptz < $22)`;
  const newer = position?.direction === "newer";
  const order = newer ? "ASC" : "DESC";
  const pageSql = `SELECT ${row}.sequence::text AS position,${ceilingSql}::text AS ceiling,${input.kind === "run" ? runSummary : input.kind === "finding" ? findingSummary : "h.data"} AS data
    FROM ${source} WHERE ${matching}
    AND ($4::bigint IS NULL OR CASE WHEN $15::boolean THEN ${row}.sequence>$4::bigint ELSE ${row}.sequence<$4::bigint END)
    ORDER BY ${row}.sequence ${order} LIMIT $7`;
  const page = await store.query(
    // Group sizes cover every matching agent, not only this page. They come
    // back even when the page is empty.
    grouped
      ? `${prefix}SELECT page.*,sizes.groups FROM (
          SELECT COALESCE(jsonb_object_agg(grp,size),'{}') AS groups FROM (
            SELECT h.data->>'listGroup' AS grp,count(*)::int AS size
            FROM ${source} WHERE ${matching} GROUP BY 1) counted) sizes
        LEFT JOIN (${pageSql}) page ON true ORDER BY page.position::bigint ${order}`
      : prefix + pageSql,
    [
      store.owner,
      input.kind,
      position?.ceiling || null,
      position?.before || null,
      input.projectId || null,
      input.agentId || null,
      input.pageSize + 1,
      input.search,
      input.rootId || null,
      input.rootsOnly,
      input.status || null,
      input.activeOnly,
      ACTIVE,
      input.name || null,
      newer,
      input.agentStatus || null,
      input.runOutcomes || null,
      input.runType ?? null,
      input.runState ?? null,
      input.runResult ?? null,
      input.startedFrom ?? null,
      input.startedBefore ?? null,
    ],
  );
  const groupCounts = page.rows[0]?.groups as
    | Record<string, number>
    | undefined;
  const rows = page.rows.filter((row) => row.position) as (HistoryRow & {
    ceiling?: string;
  })[];
  // Cursors exist only for returned rows, so an empty page needs no watermark.
  const ceiling = position?.ceiling || rows[0]?.ceiling || "0";
  for (const row of rows) delete row.ceiling;
  if (input.kind === "run")
    for (const row of rows) row.data = decorateRun(row.data);
  // Movement availability is part of both full and lightweight agent responses.
  // Fetch only the saved order's two edges, before filtering or pagination.
  const readEdges = async () =>
    (
      await store.query(
        `SELECT
          (SELECT id::text FROM lux_records WHERE owner=$1 AND kind='agent' AND data->>'archivedAt' IS NULL
           ORDER BY COALESCE((data->>'listOrder')::numeric,0),data->>'createdAt' DESC,id DESC LIMIT 1) AS first,
          (SELECT id::text FROM lux_records WHERE owner=$1 AND kind='agent' AND data->>'archivedAt' IS NULL
           ORDER BY COALESCE((data->>'listOrder')::numeric,0) DESC,data->>'createdAt',id LIMIT 1) AS last`,
        [store.owner],
      )
    ).rows[0];
  let edges: { first: string | null; last: string | null } | undefined;
  // Only the paged Agents list shows run results, projects and reordering.
  if (
    input.kind === "agent" &&
    rows.length &&
    options.includeRelated !== false
  ) {
    const agentIds = rows.map((row) => row.data.id);
    const [latest, recent, projects, ends] = await Promise.all([
      store.query(
        `SELECT ${runSummary} summary FROM unnest($2::text[]) a(agent_id)
      CROSS JOIN LATERAL (SELECT r.* FROM lux_records r WHERE r.owner=$1 AND r.kind='run' AND r.data->>'agentId'=a.agent_id AND ${statusRunSql("r")} ORDER BY r.sequence DESC LIMIT 1) h`,
        [store.owner, agentIds],
      ),
      // Outcomes of the last ten runs, oldest first.
      store.query(
        `SELECT a.agent_id,array_agg(o.outcome ORDER BY h.sequence) AS outcomes FROM unnest($2::text[]) a(agent_id)
      CROSS JOIN LATERAL (SELECT r.id,r.owner,r.data,r.sequence FROM lux_records r WHERE r.owner=$1 AND r.kind='run' AND r.data->>'agentId'=a.agent_id AND ${statusRunSql("r")} ORDER BY r.sequence DESC LIMIT 10) h
      CROSS JOIN LATERAL (SELECT ${runOutcomeSql("h", bugSeenSql("h"))} AS outcome) o
      GROUP BY a.agent_id`,
        [store.owner, agentIds],
      ),
      store.query(
        "SELECT id::text,data->>'name' name,data->>'origin' origin FROM lux_records WHERE owner=$1 AND kind='project' AND id=ANY($2::uuid[])",
        [store.owner, [...new Set(rows.map((row) => row.data.projectId))]],
      ),
      readEdges(),
    ]);
    edges = ends;
    const byAgent = new Map(
      latest.rows.map((row) => [row.summary.agentId, decorateRun(row.summary)]),
    );
    const outcomes = new Map(
      recent.rows.map((row) => [row.agent_id, row.outcomes]),
    );
    const names = new Map(
      projects.rows.map((project) => [project.id, project.name]),
    );
    const origins = new Map(
      projects.rows.map((project) => [project.id, project.origin]),
    );
    for (const row of rows)
      row.data = {
        ...row.data,
        projectOrigin: origins.get(row.data.projectId),
        projectName: names.get(row.data.projectId),
        recentRuns: outcomes.get(row.data.id) ?? [],
        ...(byAgent.has(row.data.id)
          ? { latestRun: byAgent.get(row.data.id) }
          : {}),
      };
  }
  if (input.kind === "agent" && rows.length) {
    const { first, last } = edges ?? (await readEdges());
    for (const row of rows)
      row.data = {
        ...row.data,
        ...(row.data.model ? { model: currentModel(row.data.model) } : {}),
        canMoveUp: !row.data.archivedAt && row.data.id !== first,
        canMoveDown: !row.data.archivedAt && row.data.id !== last,
      };
  }
  if (
    input.kind === "project" &&
    rows.length &&
    options.includeRelated !== false
  ) {
    const names = await store.query(
      "SELECT project_id,name FROM lux_secrets WHERE owner=$1 AND project_id=ANY($2::uuid[]) ORDER BY project_id,name LIMIT 1000",
      [store.owner, rows.map((row) => row.data.id)],
    );
    for (const row of rows)
      row.data = {
        ...row.data,
        credentialNames: names.rows
          .filter((secret) => secret.project_id === row.data.id)
          .map((secret) => secret.name),
      };
  }
  return {
    ...historyPage(rows, selection, ceiling),
    ...(groupCounts ? { groupCounts } : {}),
  };
}
