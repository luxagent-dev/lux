import * as z from "zod";
import type { PostgresStore, TraceFragments } from "./postgres.ts";
import { ensure, traceStepSchema, type Evidence } from "./domain.ts";
import { dataPageInput } from "./workspace-data-inputs.ts";

export async function* exportEvidence(
  store: PostgresStore,
  evidence: Evidence[],
) {
  // A fragment appears as its own record and as part of a parent. Keep the
  // download across chunks only until the last record that needs it.
  const lastUse = new Map<string, string>();
  for (const item of evidence) {
    if (item.trace?.fragmentOf) lastUse.set(item.id, item.id);
    if (item.trace?.parts) {
      const parts = traceStepSchema.shape.parts.safeParse(item.trace.parts);
      // Hydration rejects invalid manifests before following any reference.
      if (parts.data)
        for (const id of parts.data) lastUse.set(id.toLowerCase(), item.id);
    }
  }
  const fragments: TraceFragments = new Map();
  for (let i = 0; i < evidence.length; i += 20) {
    const chunk = await Promise.all(
      evidence
        .slice(i, i + 20)
        .map((e) => store.get("evidence", e.id, fragments)),
    );
    for (const item of chunk) {
      const ids = item.trace?.fragmentOf
        ? [item.id]
        : (item.trace?.parts ?? []);
      for (const part of ids) {
        const id = part.toLowerCase();
        if (lastUse.get(id) === item.id) {
          fragments.delete(id);
          lastUse.delete(id);
        }
      }
    }
    yield (i ? "," : "") + chunk.map((e) => JSON.stringify(e)).join(",");
  }
}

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
