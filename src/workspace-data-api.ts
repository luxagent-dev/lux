import {
  runDataDeletionInput,
  runDataRetryInput,
  dataPageInput,
  workspaceDataInput,
  workspaceDataUpdateInput,
} from "./workspace-data-inputs.ts";
import { requestRunDataDeletion } from "./run-data-deletions.ts";
import * as z from "zod";
import type { PostgresStore } from "./postgres.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";
import { dataPrivacy } from "./workspace-data.ts";
import {
  settingRevision,
  requireSettingRevision,
} from "./setting-revisions.ts";
import {
  evidenceRetention,
  saveEvidenceRetention,
} from "./evidence-retention.ts";
import { jsonBody } from "./request-body.ts";
import { ensure } from "./domain.ts";
const send = (data: unknown) =>
  Response.json(data, { headers: { "Cache-Control": "no-store" } });
async function workspaceData(store: PostgresStore) {
  const [privacy, retention] = await Promise.all([
    dataPrivacy(store),
    evidenceRetention(store),
  ]);
  return workspaceDataInput.parse({
    ...privacy,
    evidenceDays: retention.days,
  });
}

export async function workspaceDataAPI(
  request: Request,
  store: PostgresStore,
  path: string,
) {
  if (
    path !== "/api/workspace/data" &&
    !path.startsWith("/api/workspace/data/deletions")
  )
    return;
  if (path.startsWith("/api/workspace/data/deletions"))
    return deletionAPI(request, store, path);
  ensure(
    currentWorkspaceRequest()?.company,
    "Select a company workspace.",
    409,
  );
  if (request.method === "GET") {
    const data = await workspaceData(store);
    return send({ ...data, revision: settingRevision(data) });
  }
  ensure(request.method === "PUT", "Method not allowed.", 405);
  const { expectedRevision, evidenceDays, ...privacy } =
    workspaceDataUpdateInput.parse(await jsonBody(request));
  return store.transaction(async () => {
    requireSettingRevision(
      await workspaceData(store),
      expectedRevision,
      "Data controls changed. Load the latest settings before saving.",
    );
    await saveEvidenceRetention(store, { days: evidenceDays });
    await store.query(
      "INSERT INTO lux_workspace_data_controls(owner,settings) VALUES($1,$2) ON CONFLICT(owner) DO UPDATE SET settings=$2,updated_at=now()",
      [store.owner, JSON.stringify(privacy)],
    );
    const data = await workspaceData(store);
    return send({ ...data, revision: settingRevision(data) });
  });
}

async function deletionAPI(
  request: Request,
  store: PostgresStore,
  path: string,
) {
  const context = currentWorkspaceRequest();
  ensure(context?.company, "Select a company workspace.", 409);
  if (path === "/api/workspace/data/deletions") {
    if (request.method === "GET") {
      const url = new URL(request.url);
      const query = dataPageInput.parse(
        Object.fromEntries(
          [...url.searchParams].filter(([key]) => key !== "workspace"),
        ),
      );
      const rows = await store.query(
        'SELECT id,sequence::text AS cursor,run_id AS "runId",state,phase,artifacts_deleted AS "artifactsDeleted",provider_total AS "providerTotal",cardinality(provider_confirmed) AS "providerConfirmed",records_deleted AS "recordsDeleted",last_error AS "lastError",created_at AS "createdAt",completed_at AS "completedAt" FROM lux_run_data_deletions WHERE owner=$1 AND ($2::bigint IS NULL OR sequence<$2) ORDER BY sequence DESC LIMIT $3',
        [store.owner, query.cursor || null, query.limit + 1],
      );
      const jobs = rows.rows.slice(0, query.limit);
      return send({
        jobs,
        nextCursor: rows.rows.length > query.limit ? jobs.at(-1)!.cursor : null,
      });
    }
    ensure(request.method === "POST", "Method not allowed.", 405);
    const input = runDataDeletionInput.parse(await jsonBody(request));
    return Response.json(
      await requestRunDataDeletion(
        store,
        input.runId,
        context.actor,
        input.reason,
      ),
      { status: 202, headers: { "Cache-Control": "no-store" } },
    );
  }
  const match = path.match(
    /^\/api\/workspace\/data\/deletions\/([a-f0-9-]{36})(\/retry)?$/,
  );
  ensure(match, "Deletion operation not found.", 404);
  const id = z.uuid().parse(match[1]);
  if (!match[2] && request.method === "GET") {
    const row = (
      await store.query(
        'SELECT id,run_id AS "runId",state,phase,artifacts_deleted AS "artifactsDeleted",provider_total AS "providerTotal",cardinality(provider_confirmed) AS "providerConfirmed",records_deleted AS "recordsDeleted",last_error AS "lastError",created_at AS "createdAt",completed_at AS "completedAt" FROM lux_run_data_deletions WHERE owner=$1 AND id=$2',
        [store.owner, id],
      )
    ).rows[0];
    ensure(row, "Deletion request not found.", 404);
    return send(row);
  }
  ensure(match[2] && request.method === "POST", "Method not allowed.", 405);
  runDataRetryInput.parse(await jsonBody(request));
  const result = await store.query(
    "UPDATE lux_run_data_deletions SET state=CASE WHEN deletion_started_at IS NULL THEN 'stopping' ELSE 'deleting' END,attempts=0,last_error=NULL,next_attempt_at=now(),lease_id=NULL,lease_until=NULL,updated_at=now() WHERE owner=$1 AND id=$2 AND state<>'complete' AND (lease_until IS NULL OR lease_until<now()) RETURNING id",
    [store.owner, id],
  );
  ensure(
    result.rowCount,
    "Deletion is complete or another worker is processing it.",
    409,
  );
  return send({ id, queued: true });
}
