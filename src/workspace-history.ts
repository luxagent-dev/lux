import { createHash } from "node:crypto";
import { z } from "zod";
import { ensure } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";

export const historyQuerySchema = z
  .object({
    kind: z.enum(["run", "finding", "project", "agent"]),
    pageSize: z.number().int().min(1).max(100).default(50),
    cursor: z.string().max(1000).optional(),
    projectId: z.string().uuid().optional(),
    agentId: z.string().uuid().optional(),
  })
  .strict();
const positionSchema = z
  .object({
    before: z
      .string()
      .regex(/^\d{1,19}$/)
      .refine((value) => BigInt(value) <= 9223372036854775807n),
    ceiling: z
      .string()
      .regex(/^\d{1,19}$/)
      .refine((value) => BigInt(value) <= 9223372036854775807n),
    query: z.string().length(64),
  })
  .strict();
export const historyPageByteLimit = 384 * 1024;
const runSummary = `jsonb_strip_nulls(jsonb_build_object(
  'id',data->'id','agentId',data->'agentId','state',data->'state',
  'stopReason',data->'stopReason','createdAt',data->'createdAt','updatedAt',data->'updatedAt',
  'actions',data->'actions','projectId',data#>'{snapshot,project,id}',
  'agentName',data#>'{snapshot,agent,name}',
  'completedAt',data->'completedAt','uncertainWrite',data->'uncertainWrite',
  'fixCheck',COALESCE(data->'nativeCheck',data->'fixCheck'),'fixResult',data->'fixResult',
  'regression',COALESCE(data#>'{snapshot,agent,nativeRegression,findingId}',data#>'{snapshot,agent,regression,findingId}')))`;
const findingSummary = `jsonb_strip_nulls(jsonb_build_object(
  'id',data->'id','runId',data->'runId','projectId',data->'projectId',
  'title',data->'title','surface',data->'surface','status',data->'status',
  'createdAt',data->'createdAt','observedAt',data->'observedAt',
  'verifiedAt',data->'verifiedAt','duplicateOf',data->'duplicateOf',
  'duplicateReason',data->'duplicateReason','regressionOf',data->'regressionOf',
  'resolution',data->'resolution','fixRunId',data->'fixRunId','fixedAt',data->'fixedAt'))`;

// Sequence cursors give each traversal an insertion watermark. Updates remain
// current; new records appear on refresh rather than shifting older pages.
export async function workspaceHistory(store: PostgresStore, raw: unknown) {
  const input = historyQuerySchema.parse(raw);
  ensure(
    !input.agentId || input.kind === "run",
    "Agent filtering applies to runs.",
  );
  const query = createHash("sha256")
    .update(
      JSON.stringify([store.owner, input.kind, input.projectId, input.agentId]),
    )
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
      position!.query === query,
      "History cursor belongs to a different query.",
    );
  }
  const ceiling =
    position?.ceiling ||
    (
      await store.query(
        "SELECT COALESCE(max(sequence),0)::text AS value FROM lux_records WHERE owner=$1 AND kind=$2",
        [store.owner, input.kind],
      )
    ).rows[0].value;
  const rows = (
    await store.query(
      `SELECT sequence::text AS position,${input.kind === "run" ? runSummary : input.kind === "finding" ? findingSummary : "data"} AS data
    FROM lux_records WHERE owner=$1 AND kind=$2 AND sequence<=$3::bigint
    AND ($4::bigint IS NULL OR sequence<$4::bigint)
    AND ($5::text IS NULL OR CASE WHEN kind='run' THEN data#>>'{snapshot,project,id}' WHEN kind='project' THEN id::text ELSE data->>'projectId' END=$5)
    AND ($6::text IS NULL OR data->>'agentId'=$6)
    ORDER BY sequence DESC LIMIT $7`,
      [
        store.owner,
        input.kind,
        ceiling,
        position?.before || null,
        input.projectId || null,
        input.agentId || null,
        input.pageSize + 1,
      ],
    )
  ).rows;
  const items: Record<string, unknown>[] = [];
  let bytes = 0;
  for (const row of rows.slice(0, input.pageSize)) {
    const size = Buffer.byteLength(JSON.stringify(row.data));
    if (bytes + size > historyPageByteLimit) break;
    bytes += size;
    items.push(row.data);
  }
  ensure(
    !rows.length || items.length > 0,
    "This record exceeds the history page limit. Open it by ID.",
    413,
  );
  const nextCursor =
    rows.length > items.length
      ? Buffer.from(
          JSON.stringify({
            before: rows[items.length - 1]!.position,
            ceiling,
            query,
          }),
        ).toString("base64url")
      : null;
  return { items, nextCursor };
}
