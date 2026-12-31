import { randomBytes, randomUUID } from "node:crypto";
import * as z from "zod";
import { database, PostgresStore } from "./postgres.ts";
import { jsonBody } from "./request-body.ts";
import { ensure } from "./domain.ts";
import type { Run } from "./domain.ts";
import { digest, unseal } from "./secrets.ts";
import { connectorInput, connectorHeartbeatInput } from "./connector-inputs.ts";
import {
  connectorHealthy,
  connectorTargetOrigins,
  connectorTokenCreators,
  listConnectors,
  requireAgentExecution,
} from "./connectors.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";
import { runLimits } from "./run-limits.ts";
import { terminalRun } from "./run-transitions.ts";
import { recordWorkspaceAudit } from "./workspace-audit-events.ts";
import { asBookkeeping } from "./dispatch-pacing.ts";
const send = (data: unknown) =>
  Response.json(data, { headers: { "Cache-Control": "no-store" } });
export async function workspaceConnectorAPI(
  request: Request,
  store: PostgresStore,
  path: string,
) {
  if (!path.startsWith("/api/workspace/connectors")) return;
  const context = currentWorkspaceRequest();
  ensure(context?.company, "Select a company workspace.", 409);
  if (request.method === "GET" && path === "/api/workspace/connectors") {
    if (context.role !== "admin") return send(await listConnectors(store));
    const [connectors, creators] = await Promise.all([
      listConnectors(store),
      connectorTokenCreators(store),
    ]);
    return send(
      connectors.map((connector) => ({
        ...connector,
        tokenCreatedBy: creators.get(connector.id) ?? null,
      })),
    );
  }
  return store.transaction(async () => {
    if (path === "/api/workspace/connectors" && request.method === "POST") {
      const input = connectorInput.parse(await jsonBody(request));
      const count = (
        await store.query(
          "SELECT count(*)::int AS n FROM lux_connectors WHERE owner=$1 AND revoked_at IS NULL",
          [store.owner],
        )
      ).rows[0].n;
      ensure(
        count < 20,
        "Revoke an unused connector before adding another.",
        409,
      );
      const id = randomUUID(),
        token = randomBytes(32).toString("base64url");
      await store.query(
        "INSERT INTO lux_connectors(id,owner,name,origins,image,capacity,token_hash) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [
          id,
          store.owner,
          input.name,
          input.origins,
          input.image,
          input.capacity,
          digest(token),
        ],
      );
      store.noteAuditResource("connector", id, "create");
      return send({ id, token });
    }
    const match = path.match(
      /^\/api\/workspace\/connectors\/([a-f0-9-]{36})(\/rotate)?$/,
    );
    ensure(match, "Connector not found.", 404);
    const id = z.uuid().parse(match[1]);
    const row = (
      await store.query(
        "SELECT * FROM lux_connectors WHERE owner=$1 AND id=$2 AND revoked_at IS NULL",
        [store.owner, id],
      )
    ).rows[0];
    ensure(row, "Connector not found.", 404);
    if (request.method === "DELETE" && !match[2]) {
      await store.query(
        "UPDATE lux_connectors SET revoked_at=now() WHERE owner=$1 AND id=$2",
        [store.owner, id],
      );
      await store.query(
        "UPDATE lux_jobs SET connector_remove=true,token_hash='' WHERE owner=$1 AND connector_id=$2 AND state<>'retired'",
        [store.owner, id],
      );
      await store.query(
        "UPDATE lux_records r SET data=jsonb_set(jsonb_set(data,'{state}','\"stopping\"'),'{stopReason}','\"Private connector revoked\"') WHERE owner=$1 AND kind='run' AND id IN (SELECT run_id FROM lux_jobs WHERE owner=$1 AND connector_id=$2 AND state<>'retired') AND data->>'state' NOT IN ('completed','stopped','failed')",
        [store.owner, id],
      );
      store.noteAuditResource("connector", id, "delete");
      return send({ revoked: true });
    }
    ensure(
      !(
        await store.query(
          "SELECT 1 FROM lux_jobs WHERE owner=$1 AND connector_id=$2 AND state<>'retired'",
          [store.owner, id],
        )
      ).rowCount,
      "Stop runs and finish worker cleanup before updating this connector.",
      409,
    );
    if (request.method === "POST" && match[2]) {
      z.object({})
        .strict()
        .parse(await jsonBody(request));
      const token = randomBytes(32).toString("base64url");
      await store.query(
        "UPDATE lux_connectors SET token_hash=$3,lease_id=NULL,heartbeat_at=NULL WHERE owner=$1 AND id=$2",
        [store.owner, id, digest(token)],
      );
      store.noteAuditResource("connector-token", id, "rotate");
      return send({ id, token });
    }
    ensure(request.method === "PUT" && !match[2], "Method not allowed.", 405);
    const input = connectorInput.parse(await jsonBody(request));
    await store.query(
      "UPDATE lux_connectors SET name=$3,origins=$4,image=$5,capacity=$6 WHERE owner=$1 AND id=$2",
      [store.owner, id, input.name, input.origins, input.image, input.capacity],
    );
    store.noteAuditResource("connector", id, "update");
    return send({ id });
  });
}
export async function connectorAPI(request: Request) {
  ensure(request.method === "POST", "Method not allowed.", 405);
  const token =
    request.headers.get("authorization")?.replace(/^Bearer /, "") || "";
  ensure(
    token.length >= 40 && token.length <= 100,
    "Invalid connector identity.",
    401,
  );
  const row = (
    await database().query(
      "SELECT owner,id FROM lux_connectors WHERE token_hash=$1",
      [digest(token)],
    )
  ).rows[0];
  ensure(row, "Connector authorization expired or invalid.", 401);
  const input = connectorHeartbeatInput
    .extend({
      absent: z
        .array(z.object({ runId: z.uuid(), attemptId: z.uuid() }).strict())
        .max(10)
        .default([]),
    })
    .parse(await jsonBody(request, 16000));
  const store = new PostgresStore(row.owner);
  return store.transaction(async () => {
    const connector = (
      await store.query(
        "SELECT * FROM lux_connectors WHERE owner=$1 AND id=$2 AND token_hash=$3 FOR UPDATE",
        [row.owner, row.id, digest(token)],
      )
    ).rows[0];
    ensure(connector, "Connector authorization expired or invalid.", 401);
    ensure(
      !connector.installation_id ||
        connector.installation_id === input.installationId,
      "This connector is bound to another installation.",
      409,
    );
    ensure(
      !connector.lease_id ||
        connector.lease_id === input.leaseId ||
        Date.parse(connector.heartbeat_at) <= Date.now() - 120000,
      "Another connector process holds the lease.",
      409,
    );
    // A heartbeat from the same healthy process only proves it is alive. Work
    // never waits for that, so it leaves an idle dispatcher asleep. A new
    // process, image, or protocol, or a return from offline, wakes it.
    const liveness =
      connectorHealthy(connector) &&
      connector.installation_id === input.installationId &&
      connector.lease_id === input.leaseId &&
      connector.reported_image === input.image &&
      connector.protocol === input.protocol;
    const saveHeartbeat = () =>
      store.query(
        "UPDATE lux_connectors SET installation_id=$3,lease_id=$4,heartbeat_at=now(),reported_image=$5,protocol=$6 WHERE owner=$1 AND id=$2",
        [
          row.owner,
          row.id,
          input.installationId,
          input.leaseId,
          input.image,
          input.protocol,
        ],
      );
    await (liveness ? asBookkeeping(saveHeartbeat) : saveHeartbeat());
    Object.assign(connector, {
      heartbeat_at: new Date().toISOString(),
      reported_image: input.image,
      protocol: input.protocol,
    });
    for (const machine of input.machines) {
      const result = await store.query(
        "UPDATE lux_jobs SET machine_id=$5,connector_machine_state=$6,state=CASE WHEN $6='started' AND state='launching' THEN 'active' ELSE state END WHERE owner=$1 AND connector_id=$2 AND run_id=$3 AND attempt_id=$4 AND state IN ('launching','active','retiring') AND (machine_id IS NULL OR machine_id=$5) RETURNING run_id",
        [
          row.owner,
          row.id,
          machine.runId,
          machine.attemptId,
          machine.id,
          machine.state,
        ],
      );
      if (result.rowCount && machine.state === "started")
        await store.query(
          "UPDATE lux_reservations SET machine_id=$4,machine_started_at=COALESCE(machine_started_at,now()) WHERE owner=$1 AND run_id=$2 AND attempt_id=$3",
          [row.owner, machine.runId, machine.attemptId, machine.id],
        );
    }
    for (const absent of input.absent) {
      const result = await store.query(
        "UPDATE lux_jobs SET connector_machine_state='destroyed',compute_stopped_at=COALESCE(compute_stopped_at,now()),connector_remove=true,state='retiring',token_hash='' WHERE owner=$1 AND connector_id=$2 AND run_id=$3 AND attempt_id=$4 AND state IN ('launching','active','retiring') RETURNING run_id",
        [row.owner, row.id, absent.runId, absent.attemptId],
      );
      if (result.rowCount)
        await store.query(
          "UPDATE lux_reservations SET machine_stopped_at=COALESCE(machine_stopped_at,now()) WHERE owner=$1 AND run_id=$2 AND attempt_id=$3",
          [row.owner, absent.runId, absent.attemptId],
        );
    }
    const active = (
      await store.query(
        "SELECT * FROM lux_jobs WHERE owner=$1 AND connector_id=$2 AND state IN ('launching','active','retiring') ORDER BY created_at LIMIT 10",
        [row.owner, row.id],
      )
    ).rows;
    let claimedAttempt: string | undefined;
    if (
      input.acceptWork &&
      connectorHealthy(connector) &&
      active.length < connector.capacity
    ) {
      const queued = (
        await store.query(
          "SELECT * FROM lux_jobs WHERE owner=$1 AND connector_id=$2 AND state='queued' AND expires_at>now() ORDER BY created_at,run_id LIMIT 1 FOR UPDATE SKIP LOCKED",
          [row.owner, row.id],
        )
      ).rows[0];
      if (queued) {
        const run = await store.get("run", queued.run_id);
        if (
          !terminalRun(run.state) &&
          !["stopping", "cleaning"].includes(run.state)
        ) {
          await requireAgentExecution(
            store,
            run.snapshot.agent,
            run.snapshot.project,
            true,
          );
          const expiresAt = new Date(
            Date.now() + (runLimits(run).minutes + 10) * 60000,
          );
          await store.query(
            "UPDATE lux_jobs SET state='launching',started_at=now(),expires_at=$3 WHERE owner=$1 AND run_id=$2",
            [row.owner, run.id, expiresAt],
          );
          await store.update("run", run.id, {
            deadline: Date.now() + runLimits(run).minutes * 60000,
          });
          active.push({ ...queued, state: "launching", expires_at: expiresAt });
          claimedAttempt = queued.attempt_id;
          await recordWorkspaceAudit(store, {
            actor: `connector:${row.id}`,
            action: "run.worker.claimed",
            resourceId: run.id,
          });
        }
      }
    }
    const assignments = [];
    const runs = new Map(
      active.length
        ? (
            await store.query(
              "SELECT id::text AS id,data FROM lux_records WHERE owner=$1 AND kind='run' AND id=ANY($2::uuid[])",
              [row.owner, active.map((job) => job.run_id)],
            )
          ).rows.map(({ id, data }) => [id as string, data as Run])
        : [],
    );
    for (const job of active) {
      const run = runs.get(job.run_id);
      ensure(run, "run not found.", 404);
      const remove =
        !!connector.revoked_at ||
        job.connector_remove ||
        new Date(job.expires_at).getTime() <= Date.now() ||
        terminalRun(run.state) ||
        job.state === "retiring";
      assignments.push({
        runId: job.run_id,
        attemptId: job.attempt_id,
        action: remove ? "remove" : "start",
        expiresAt: new Date(job.expires_at).getTime(),
        origins: connectorTargetOrigins(
          run.snapshot.agent,
          run.snapshot.project,
        ),
        ...(!remove &&
        connectorHealthy(connector) &&
        job.attempt_id === claimedAttempt
          ? { token: unseal(job.token_box, job.run_id) }
          : {}),
      });
    }
    return send({
      id: row.id,
      image: connector.image,
      revoked: !!connector.revoked_at,
      healthy: connectorHealthy(connector),
      assignments,
    });
  });
}
