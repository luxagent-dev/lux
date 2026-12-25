import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { once } from "node:events";
import { startBrowserProxy } from "../src/browser-network.ts";
import { test } from "node:test";
import {
  connectorCycle,
  type ConnectorClient,
} from "../src/connector-client.ts";
import { connectorTargetPolicy } from "../src/connector-target-policy.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { Executor } from "../src/executor.ts";
import { remoteStore, type RPC } from "../src/remote.ts";

const approved = "https://approved.example";
const other = "https://other.example";

test("connector passes only locally approved assignment origins to the host", async () => {
  const runId = randomUUID();
  const attemptId = randomUUID();
  const calls: unknown[][] = [];
  let origins = [other];
  const client: ConnectorClient = {
    origin: "https://control.example",
    token: "fixture",
    image: "fixture-image",
    origins: [approved, "https://another-approved.example"],
    leaseId: randomUUID(),
    state: { installationId: randomUUID(), attempts: [] },
    save: async () => {},
    fetch: () =>
      Promise.resolve(
        Response.json({
          id: randomUUID(),
          image: "fixture-image",
          revoked: false,
          healthy: true,
          assignments: [
            {
              runId,
              attemptId,
              action: "start",
              expiresAt: Date.now() + 60000,
              origins,
              token: "fixture",
            },
          ],
        }),
      ),
    host: {
      list: async () => [],
      get: async () => null,
      create: async (...args) => {
        calls.push(args);
        return { id: "worker", name: runId, state: "started", config: {} };
      },
      destroy: async () => {},
    },
  };
  await assert.rejects(() => connectorCycle(client), /not approved/);
  assert.deepEqual(calls, []);
  origins = [approved];
  await connectorCycle(client);
  assert.deepEqual(calls[0]?.[4], [approved]);
});

test("worker applies launch approval to each loaded run and target action", async () => {
  const runId = randomUUID();
  const rpc: RPC = async <T>() => delivery as T;
  const store = remoteStore(rpc, (run) => policy.checkRun(run));
  const policy = connectorTargetPolicy(JSON.stringify([approved]))!;
  const snapshot = {
    project: projectSchema.parse({ origin: approved, allowLocal: true }),
    agent: agentSchema.parse({
      name: "Target approval",
      projectId: randomUUID(),
      task: "Read the approved target",
    }),
  };
  let delivery: unknown = { snapshot };
  const run = await store.get("run", runId);
  assert.deepEqual(run.snapshot, snapshot);

  delivery = {
    snapshot: { ...snapshot, project: { ...snapshot.project, origin: other } },
  };
  await assert.rejects(async () => store.get("run", runId), /not approved/);

  // The action boundary also checks a snapshot supplied directly by its caller.
  const executor = new Executor(store, policy);
  await assert.rejects(
    () =>
      executor.guard(
        {
          ...run,
          snapshot: {
            ...run.snapshot,
            agent: { ...run.snapshot.agent, additionalOrigins: [other] },
          },
        },
        approved,
        "GET",
      ),
    /not approved/,
  );
  assert.throws(() => connectorTargetPolicy("[]"));
});

test("browser tunnel checks the exact HTTPS origin and connection port", async () => {
  const checks: [string, number, string][] = [];
  const proxy = await startBrowserProxy(async (hostname, port, origin) => {
    checks.push([hostname, port, origin]);
    throw new Error("Fixture blocks all outbound traffic");
  });
  try {
    const socket = connect(Number(new URL(proxy.server).port), "127.0.0.1");
    try {
      await once(socket, "connect");
      const response = once(socket, "data");
      socket.write(
        "CONNECT approved.example:80 HTTP/1.1\r\nHost: approved.example:80\r\n\r\n",
      );
      const [chunk] = await response;
      assert.match(String(chunk), /^HTTP\/1\.1 403 /);
      assert.deepEqual(checks, [
        ["approved.example", 80, "https://approved.example:80"],
      ]);
    } finally {
      socket.destroy();
    }
  } finally {
    await proxy.close();
  }
});
