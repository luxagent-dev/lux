import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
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
  const policy = connectorTargetPolicy(JSON.stringify([approved]));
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

test(
  "a worker started by an older command keeps its first targets",
  { concurrency: 2 },
  async (t) => {
    const snapshot = {
      project: {
        ...projectSchema.parse({ name: "Older command", origin: approved }),
        id: "project",
      },
      agent: {
        ...agentSchema.parse({
          name: "Older command",
          projectId: "project",
          task: "Read the approved target",
          connectorId: randomUUID(),
        }),
        id: "agent",
      },
    };
    const checks = [false, true].map((changed) =>
      t.test(changed ? "changed target" : "same target", async () => {
        const run = { id: randomUUID(), state: "completed", snapshot };
        const server = createServer(async (req, res) => {
          for await (const _ of req);
          const value = req.url!.endsWith("/bootstrap")
            ? { run, credentials: {} }
            : req.url!.endsWith("/store")
              ? changed
                ? {
                    ...run,
                    snapshot: {
                      ...snapshot,
                      project: { ...snapshot.project, origin: other },
                    },
                  }
                : run
              : null;
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ value }));
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          LUX_TEST_TRANSPORT: "1",
          LUX_RUN_ID: run.id,
          LUX_RUN_TOKEN: "fixture",
          LUX_EXPIRES_AT: String(Date.now() + 180000),
          APP_ORIGIN: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        };
        delete env.LUX_CONNECTOR_TARGET_ORIGINS;
        const child = spawn(process.execPath, ["src/worker.ts"], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        child.stdout.on("data", (data) => (output += data));
        child.stderr.on("data", (data) => (output += data));
        const watchdog = setTimeout(() => child.kill("SIGKILL"), 60000);
        try {
          const [code] = await once(child, "close");
          assert.equal(code, changed ? 1 : 0, output);
          assert.match(
            output,
            /Update the Lux repository on the connector host/,
          );
          if (changed) assert.match(output, /has not approved this run target/);
          else assert.doesNotMatch(output, /has not approved/);
        } finally {
          clearTimeout(watchdog);
          child.kill("SIGKILL");
          server.closeAllConnections();
          server.close();
        }
      }),
    );
    await Promise.all(checks);
  },
);

test("WebSockets open on an approved http target and only there", async () => {
  const site = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><p id="own">Waiting</p><p id="other">Waiting</p>
      <script>
        const open = (id, url) => {
          const show = text => document.getElementById(id).textContent = text;
          const socket = new WebSocket(url);
          socket.onmessage = event => show(event.data);
          socket.onerror = () => show("Refused");
        };
        open("own", "ws://" + location.host);
        open("other", new URLSearchParams(location.search).get("other"));
      </script>`);
  });
  const neighbor = createServer();
  let neighborSockets = 0;
  new WebSocketServer({ server: site }).on("connection", (socket) =>
    socket.send("Connected"),
  );
  new WebSocketServer({ server: neighbor }).on("connection", (socket) => {
    neighborSockets++;
    socket.send("Connected");
  });
  site.listen(0, "127.0.0.1");
  neighbor.listen(0, "127.0.0.1");
  await Promise.all([once(site, "listening"), once(neighbor, "listening")]);
  const address = (server: typeof site) =>
    `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const origin = `http://${address(site)}`;
  const directory = await mkdtemp(join(tmpdir(), "lux-connector-socket-"));
  const store = new Store(directory);
  const runner = new Runner(
    store,
    undefined,
    connectorTargetPolicy(JSON.stringify([origin])),
  );
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ origin, allowLocal: true }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        projectId: project.id,
        name: "Live page",
        task: "Use the live page.",
        rules: [{ path: "/*", methods: ["GET"] }],
      }),
    );
    const run = await runner.startRun(agent.id);
    store.update("run", run.id, { state: "running" });
    run.state = "running";
    const browser = (action: string, args: object) =>
      runner.executor.browserAction(run, {
        identity: "browser",
        action,
        ...args,
      });
    await browser("navigate", {
      url: `${origin}/?other=ws://${address(neighbor)}`,
    });
    await browser("wait", { selector: "#own:text('Connected')" });
    await browser("wait", { selector: "#other:text('Refused')" });
    assert.equal(neighborSockets, 0);
  } finally {
    await runner.executor.close();
    for (const server of [site, neighbor]) {
      server.closeAllConnections();
      server.close();
    }
    await rm(directory, { recursive: true, force: true });
  }
});
