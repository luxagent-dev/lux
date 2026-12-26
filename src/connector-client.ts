import * as z from "zod";
import { WORKER_PROTOCOL } from "./worker-protocol.ts";
import { ensure } from "./domain.ts";
import type { WorkerHost } from "./worker-host.ts";
const assignment = z.object({
  runId: z.uuid(),
  attemptId: z.uuid(),
  action: z.enum(["start", "remove"]),
  expiresAt: z.number().int(),
  origins: z.array(z.string()).max(100),
  token: z.string().max(100).optional(),
});
const responseInput = z.object({
  id: z.uuid(),
  image: z.string(),
  revoked: z.boolean(),
  healthy: z.boolean(),
  assignments: z.array(assignment).max(10),
});
export type ConnectorReceipt = {
  runId: string;
  attemptId: string;
  expiresAt: number;
};
export type ConnectorState = {
  installationId: string;
  attempts: ConnectorReceipt[];
};
export type ConnectorClient = {
  cleanupOnly?: boolean;
  origin: string;
  token: string;
  image: string;
  origins: string[];
  leaseId: string;
  state: ConnectorState;
  host: WorkerHost;
  save: () => Promise<void>;
  fetch?: typeof fetch;
};
// A receipt is durable before the single create call. A lost create response is
// reconciled by host metadata. It never becomes a second create attempt.
export async function connectorCycle(client: ConnectorClient) {
  const machines = await client.host.list();
  const known = new Set(
    machines.map((machine) => machine.config.metadata?.lux_attempt),
  );
  const absent = client.state.attempts
    .filter((item) => !known.has(item.attemptId))
    .map(({ runId, attemptId }) => ({ runId, attemptId }));
  const response = await (client.fetch || fetch)(
    `${client.origin}/api/connector`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${client.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        acceptWork: !client.cleanupOnly,
        installationId: client.state.installationId,
        leaseId: client.leaseId,
        image: client.image,
        protocol: WORKER_PROTOCOL,
        machines: machines.map((machine) => ({
          id: machine.id,
          runId: machine.config.metadata?.lux_run,
          attemptId: machine.config.metadata?.lux_attempt,
          state:
            machine.state === "started"
              ? "started"
              : machine.state === "created"
                ? "created"
                : "stopped",
        })),
        absent,
      }),
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    },
  );
  ensure(
    response.ok,
    `Connector control returned HTTP ${response.status}.`,
    response.status,
  );
  const control = responseInput.parse(await response.json());
  const desired = new Set(control.assignments.map((item) => item.attemptId));
  for (const machine of machines) {
    const attempt = machine.config.metadata?.lux_attempt,
      runId = machine.config.metadata?.lux_run;
    const task = control.assignments.find(
      (item) => item.attemptId === attempt && item.runId === runId,
    );
    const receipt = client.state.attempts.find(
      (item) => item.attemptId === attempt,
    );
    if (
      !task ||
      task.action === "remove" ||
      control.revoked ||
      task.expiresAt <= Date.now() ||
      (receipt && receipt.expiresAt <= Date.now())
    ) {
      ensure(runId && attempt, "Private worker is missing ownership metadata.");
      await client.host.destroy(machine, runId, attempt);
      if (!receipt)
        client.state.attempts.push({
          runId,
          attemptId: attempt,
          expiresAt: Date.now(),
        });
      await client.save();
    }
  }
  for (const task of control.assignments) {
    if (
      client.cleanupOnly ||
      task.action !== "start" ||
      !task.token ||
      !control.healthy ||
      control.revoked ||
      control.image !== client.image ||
      known.has(task.attemptId) ||
      client.state.attempts.some((item) => item.attemptId === task.attemptId)
    )
      continue;
    ensure(
      task.origins.length > 0 &&
        task.origins.every((origin) => client.origins.includes(origin)),
      "The customer host has not approved every run target.",
      403,
    );
    client.state.attempts.push({
      runId: task.runId,
      attemptId: task.attemptId,
      expiresAt: task.expiresAt,
    });
    await client.save();
    await client.host.create(
      task.runId,
      task.attemptId,
      task.token,
      task.expiresAt,
      task.origins,
    );
  }
  client.state.attempts = client.state.attempts.filter(
    (item) => desired.has(item.attemptId) || known.has(item.attemptId),
  );
  ensure(
    client.state.attempts.length <= 20,
    "Connector reconciliation needs operator review.",
    409,
  );
  await client.save();
  return control;
}
