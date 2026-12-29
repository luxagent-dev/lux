import * as z from "zod";
import type { PostgresStore, TraceFragments } from "./postgres.ts";
import { ensure } from "./domain.ts";
import { dataPageInput } from "./workspace-data-inputs.ts";
export async function runDataExport(
  request: Request,
  store: PostgresStore,
  runId: string,
) {
  const url = new URL(request.url);
  if (url.searchParams.get("format") !== "ndjson") return;
  const query = dataPageInput
    .extend({
      format: z.literal("ndjson"),
      limit: z.coerce.number().int().min(1).max(5).default(5),
    })
    .parse(
      Object.fromEntries(
        [...url.searchParams].filter(([key]) => key !== "workspace"),
      ),
    );
  await store.get("run", runId);
  ensure(
    !(
      await store.query(
        "SELECT 1 FROM lux_run_data_deletions WHERE owner=$1 AND run_id=$2",
        [store.owner, runId],
      )
    ).rowCount,
    "Run data deletion was requested. Export is unavailable.",
    410,
  );
  const rows = await store.query(
    "SELECT sequence::text AS cursor,kind,data FROM lux_records WHERE owner=$1 AND (kind='run' AND id=$2 OR data->>'runId'=$2::text) AND sequence>$3 ORDER BY sequence LIMIT $4",
    [store.owner, runId, query.cursor || "0", query.limit + 1],
  );
  const lines: string[] = [];
  const fragments: TraceFragments = new Map();
  let bytes = 0,
    cursor = query.cursor || "0";
  for (const row of rows.rows.slice(0, query.limit)) {
    let data = row.data;
    if (row.kind === "evidence")
      data = await store.get("evidence", data.id, fragments);
    const line =
      JSON.stringify({
        cursor: row.cursor,
        kind: row.kind,
        data,
      }) + "\n";
    const size = Buffer.byteLength(line);
    ensure(
      size <= 4_300_000,
      "One record exceeds the export limit. Download its evidence separately.",
      413,
    );
    if (bytes + size > 4_300_000) break;
    lines.push(line);
    bytes += size;
    cursor = row.cursor;
  }
  const more = rows.rows.some((row) => BigInt(row.cursor) > BigInt(cursor));
  return new Response(lines.join(""), {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "content-disposition": `attachment; filename="lux-run-${runId}.ndjson"`,
      "x-lux-export-kind": "run-data",
      ...(more ? { "x-lux-next-cursor": cursor } : {}),
    },
  });
}
