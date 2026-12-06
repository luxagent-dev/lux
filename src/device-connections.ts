import * as z from "zod";
import { ensure } from "./domain.ts";
import { appOrigin } from "./agent-oauth.ts";
import { requireAccountNotDeleted } from "./account-status.ts";
import {
  connectionRequestInput,
  connectionRequestState,
} from "./device-connection-inputs.ts";
import type { DeviceConnectionRequest } from "./device-connection-inputs.ts";
import type { CustomerAccess } from "./customer-access.ts";
import type { PostgresStore } from "./postgres.ts";

type RequestRow = {
  id: string;
  device_name: string;
  expires_at: Date;
  connection_id: string | null;
  verified_at: Date | null;
  name: string | null;
  connection_expires_at: Date | null;
  revoked_at: Date | null;
};
function present(row: RequestRow): DeviceConnectionRequest {
  const expiresAt = row.expires_at.toISOString();
  const verifiedAt = row.verified_at?.toISOString();
  return {
    id: row.id,
    deviceName: row.device_name,
    expiresAt,
    status: connectionRequestState({
      expiresAt,
      verifiedAt,
      connectionExpiresAt: row.connection_expires_at?.toISOString(),
      revokedAt: row.revoked_at?.toISOString(),
    }),
    ...(verifiedAt ? { verifiedAt } : {}),
    ...(row.connection_id && row.name && row.connection_expires_at
      ? {
          connection: {
            id: row.connection_id,
            name: row.name,
            expiresAt: row.connection_expires_at.toISOString(),
          },
        }
      : {}),
  };
}
async function readRequest(store: PostgresStore, id: string) {
  const row = (
    await store.query(
      `SELECT r.*,c.name,c.expires_at connection_expires_at,c.revoked_at
     FROM lux_connection_requests r LEFT JOIN lux_agent_connections c ON c.id=r.connection_id AND c.owner=r.owner
     WHERE r.owner=$1 AND r.id=$2`,
      [store.owner, id],
    )
  ).rows[0] as RequestRow | undefined;
  ensure(row, "Connection request not found.", 404);
  return row;
}
export async function createConnectionRequest(
  store: PostgresStore,
  raw: unknown,
) {
  const input = connectionRequestInput.parse(raw);
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    await store.query(
      "DELETE FROM lux_connection_requests WHERE owner=$1 AND expires_at<=now() AND id<>$2",
      [store.owner, input.id],
    );
    const existing = (
      await store.query(
        "SELECT device_name FROM lux_connection_requests WHERE owner=$1 AND id=$2",
        [store.owner, input.id],
      )
    ).rows[0];
    if (existing) {
      ensure(
        existing.device_name === input.deviceName,
        "Start a new request to change the device name.",
        409,
      );
      return present(await readRequest(store, input.id));
    }
    const count = (
      await store.query(
        "SELECT count(*)::int AS n FROM lux_connection_requests WHERE owner=$1",
        [store.owner],
      )
    ).rows[0].n;
    ensure(
      count < 20,
      "Too many connection requests. Wait ten minutes and try again.",
      429,
    );
    const inserted = await store.query(
      "INSERT INTO lux_connection_requests(id,owner,device_name) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING RETURNING id",
      [input.id, store.owner, input.deviceName],
    );
    ensure(inserted.rowCount, "Start a new connection request.", 409);
    return present(await readRequest(store, input.id));
  });
}
export async function getConnectionRequest(
  store: PostgresStore,
  id: string,
  access?: CustomerAccess,
) {
  z.string().uuid().parse(id);
  if (access?.transport !== "mcp") return present(await readRequest(store, id));
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    // Both locks are taken under the existing per-account transaction lock.
    const request = (
      await store.query(
        "SELECT * FROM lux_connection_requests WHERE owner=$1 AND id=$2 FOR UPDATE",
        [store.owner, id],
      )
    ).rows[0];
    ensure(request, "Connection request not found.", 404);
    ensure(
      new Date(request.expires_at).getTime() > Date.now(),
      "This setup request expired. Start again in Lux.",
      410,
    );
    const connection = (
      await store.query(
        `SELECT id FROM lux_agent_connections WHERE owner=$1 AND id=$2 AND resource=$3
       AND code_used AND revoked_at IS NULL AND expires_at>now() AND access_expires_at>now() FOR UPDATE`,
        [store.owner, access.id, `${appOrigin()}/mcp`],
      )
    ).rows[0];
    ensure(
      connection,
      "Verify this device through a live OAuth MCP connection.",
      403,
    );
    ensure(
      !request.connection_id || request.connection_id === connection.id,
      "This setup request was already verified by another connection. Start again in Lux.",
      409,
    );
    if (!request.connection_id) {
      await store.query(
        "UPDATE lux_connection_requests SET connection_id=$3,verified_at=now() WHERE owner=$1 AND id=$2",
        [store.owner, id, connection.id],
      );
      await store.query(
        "UPDATE lux_agent_connections SET device_name=$3,mcp_verified_at=now() WHERE owner=$1 AND id=$2",
        [store.owner, connection.id, request.device_name],
      );
    }
    return present(await readRequest(store, id));
  });
}
