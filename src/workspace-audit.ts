import { log, withLogContext } from "./operational-logs.ts";
import { createHmac, randomUUID } from "node:crypto";
import { PostgresStore, database } from "./postgres.ts";
import { claimTogether } from "./settled.ts";
import {
  currentWorkspaceRequest,
  operationQuery,
} from "./workspace-request.ts";
import { safeRequest } from "./network.ts";
import { seal, unseal } from "./secrets.ts";
import { jsonBody } from "./hosted-api.ts";
import { ensure } from "./domain.ts";
import { auditQuery, auditStreamInput } from "./workspace-audit-inputs.ts";

export const AUDIT_BATCH_SIZE = 500;
// Audit history is kept for 400 days. An expired event waits for an active
// stream to deliver it, but never past 800 days.
export const AUDIT_RETENTION_DAYS = 400;
const AUDIT_HARD_LIMIT_DAYS = 800;
const send = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

export async function workspaceAuditAPI(
  request: Request,
  store: PostgresStore,
  path: string,
): Promise<Response | undefined> {
  if (!path.startsWith("/api/workspace/audit")) return;
  ensure(
    currentWorkspaceRequest()?.company,
    "Select a company workspace.",
    409,
  );
  if (
    (path === "/api/workspace/audit" ||
      path === "/api/workspace/audit/export") &&
    request.method === "GET"
  ) {
    const query = auditQuery.parse(operationQuery(request));
    const backward = query.direction === "backward";
    const values: unknown[] = [store.owner];
    const conditions = ["owner=$1"];
    if (query.cursor) {
      values.push(query.cursor);
      conditions.push(`id${backward ? "<" : ">"}$${values.length}::bigint`);
    }
    for (const field of ["actor", "action"] as const)
      if (query[field]) {
        values.push(query[field]);
        conditions.push(`${field}=$${values.length}`);
      }
    values.push(query.limit + 1);
    const result = await store.query(
      `SELECT * FROM lux_workspace_audit WHERE ${conditions.join(" AND ")} ORDER BY id ${backward ? "DESC" : "ASC"} LIMIT $${values.length}`,
      values,
    );
    const more = result.rows.length > query.limit,
      events = result.rows.slice(0, query.limit);
    const nextCursor = more ? events.at(-1)!.id : null;
    if (path.endsWith("/export"))
      return new Response(
        events.map((event) => JSON.stringify(event)).join("\n") +
          (events.length ? "\n" : ""),
        {
          headers: {
            "content-type": "application/x-ndjson",
            "content-disposition": 'attachment; filename="lux-audit.ndjson"',
            "Cache-Control": "no-store",
            ...(nextCursor ? { "X-Lux-Next-Cursor": nextCursor } : {}),
          },
        },
      );
    return send({ events, nextCursor });
  }
  if (path === "/api/workspace/audit/stream") {
    if (request.method === "GET") {
      const row = (
        await store.query(
          'SELECT url_box,cursor::text,attempts,paused_at,lease_until,last_error AS "lastError",delivered_at AS "deliveredAt" FROM lux_workspace_audit_streams WHERE owner=$1',
          [store.owner],
        )
      ).rows[0];
      if (row) {
        row.destinationHost = new URL(
          unseal(row.url_box, `${store.owner}:audit:url`),
        ).hostname;
        delete row.url_box;
      }
      return send(
        row
          ? {
              ...row,
              configured: true,
              state: row.paused_at
                ? "paused"
                : row.lease_until &&
                    new Date(row.lease_until).getTime() > Date.now()
                  ? "delivering"
                  : "ready",
            }
          : { configured: false, state: "unconfigured" },
      );
    }
    if (request.method === "PUT") {
      const input = auditStreamInput.parse(await jsonBody(request));
      await store.query(
        `INSERT INTO lux_workspace_audit_streams(owner,url_box,secret_box,revision) VALUES($1,$2,$3,$4)
        ON CONFLICT(owner) DO UPDATE SET url_box=EXCLUDED.url_box,secret_box=EXCLUDED.secret_box,revision=EXCLUDED.revision,
        attempts=0,next_attempt_at=now(),paused_at=NULL,lease_id=NULL,lease_until=NULL,last_error=NULL`,
        [
          store.owner,
          seal(input.url, `${store.owner}:audit:url`),
          seal(input.secret, `${store.owner}:audit:secret`),
          randomUUID(),
        ],
      );
      return send({ configured: true, state: "ready" });
    }
    if (request.method === "DELETE") {
      await store.query(
        "DELETE FROM lux_workspace_audit_streams WHERE owner=$1",
        [store.owner],
      );
      return send({ configured: false, state: "unconfigured" });
    }
  }
  return send({ error: "Audit operation not found." }, 404);
}

// Streams s with events to send. A stream with nothing new is not claimed, so an
// idle stream does not write every minute.
export const auditStreamWaiting = `s.paused_at IS NULL AND EXISTS(SELECT 1 FROM lux_workspace_audit a WHERE a.owner=s.owner AND a.id>s.cursor)`;
// ready -> delivering on a leased claim; acknowledged delivery -> ready with
// cursor advanced; failure -> ready with bounded backoff; fifth failure ->
// paused. Reconfiguration -> ready. Expired leases retry the same event IDs.
// Consumers deduplicate IDs; an uncertain HTTP response can cause redelivery.
export async function deliverAuditStreams(
  limit = 1,
  deadline = Date.now() + 5000,
  sendRequest: typeof safeRequest = safeRequest,
) {
  const claim = async (busy: string[]) => {
    if (Date.now() >= deadline - 250) return;
    const lease = randomUUID();
    const row = (
      await database().query(
        `UPDATE lux_workspace_audit_streams SET lease_id=$1,lease_until=now()+interval '30 seconds'
      WHERE owner=(SELECT owner FROM lux_workspace_audit_streams s WHERE ${auditStreamWaiting} AND next_attempt_at<=now()
      AND NOT s.owner=ANY($2::text[])
      AND (lease_until IS NULL OR lease_until<now()) ORDER BY next_attempt_at,owner FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`,
        [lease, busy],
      )
    ).rows[0];
    return row ? { row, lease } : undefined;
  };
  const deliver = async ({
    row,
    lease,
  }: NonNullable<Awaited<ReturnType<typeof claim>>>) => {
    const store = new PostgresStore(row.owner);
    try {
      const events = (
        await store.query(
          "SELECT * FROM lux_workspace_audit WHERE owner=$1 AND id>$2::bigint ORDER BY id LIMIT $3",
          [row.owner, row.cursor, AUDIT_BATCH_SIZE],
        )
      ).rows;
      if (events.length) {
        const body = JSON.stringify({ events }),
          timestamp = String(Math.floor(Date.now() / 1000));
        const secret = unseal(row.secret_box, `${row.owner}:audit:secret`);
        const response = await sendRequest(
          unseal(row.url_box, `${row.owner}:audit:url`),
          {
            method: "POST",
            body,
            headers: {
              "content-type": "application/json",
              "x-lux-timestamp": timestamp,
              "x-lux-signature": createHmac("sha256", secret)
                .update(`${timestamp}.${body}`)
                .digest("hex"),
            },
            allowLocal: false,
            maxBytes: 0,
            signal: AbortSignal.timeout(
              Math.max(1, Math.min(5000, deadline - Date.now())),
            ),
          },
        );
        ensure(
          response.status >= 200 && response.status < 300,
          `Audit receiver returned HTTP ${response.status}.`,
          502,
        );
      }
      await store.query(
        `UPDATE lux_workspace_audit_streams SET cursor=$4,attempts=0,next_attempt_at=CASE WHEN $6 THEN now() ELSE now()+interval '1 minute' END,lease_id=NULL,lease_until=NULL,last_error=NULL,
        delivered_at=CASE WHEN $5 THEN now() ELSE delivered_at END WHERE owner=$1 AND revision=$2 AND lease_id=$3`,
        [
          row.owner,
          row.revision,
          lease,
          events.at(-1)?.id || row.cursor,
          events.length > 0,
          // A full batch means more events are waiting.
          events.length === AUDIT_BATCH_SIZE,
        ],
      );
    } catch (error) {
      withLogContext({ owner: row.owner }, () =>
        log.warn("Audit history could not be delivered", {
          attempt: Number(row.attempts) + 1,
          error,
        }),
      );
      await store.query(
        `UPDATE lux_workspace_audit_streams SET attempts=attempts+1,next_attempt_at=now()+make_interval(secs=>LEAST(3600,30*power(2,attempts))::int),
        paused_at=CASE WHEN attempts+1>=5 THEN now() ELSE NULL END,lease_id=NULL,lease_until=NULL,last_error='Audit delivery failed. Check the destination and save the connection to retry.'
        WHERE owner=$1 AND revision=$2 AND lease_id=$3`,
        [row.owner, row.revision, lease],
      );
    }
  };
  // A full batch can leave the same stream due again once its lease clears.
  await claimTogether(Math.min(5, limit), claim, deliver, {
    group: ({ row }) => row.owner,
  });
}

// Deletes expired audit history in bounded batches through the retention index.
export async function pruneWorkspaceAudit(deadline = Date.now() + 5000) {
  for (let batch = 0; batch < 10 && Date.now() < deadline - 250; batch++) {
    const removed = await database().query(
      `DELETE FROM lux_workspace_audit WHERE id IN (
        SELECT a.id FROM lux_workspace_audit a
        LEFT JOIN lux_workspace_audit_streams s ON s.owner=a.owner
        WHERE a.created_at < now()-make_interval(days=>$1::int)
          AND (s.owner IS NULL OR a.id<=s.cursor OR a.created_at < now()-make_interval(days=>$2::int))
        ORDER BY a.created_at,a.id LIMIT 5000)`,
      [AUDIT_RETENTION_DAYS, AUDIT_HARD_LIMIT_DAYS],
    );
    if ((removed.rowCount || 0) < 5000) return;
  }
}
