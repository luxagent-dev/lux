import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, writeFile, rm, stat } from "node:fs/promises";
// Failures: cross-workspace claims, copied installation identities, concurrent
// pollers, unapproved targets, stale images, duplicated creation after a lost
// response, broad credential delivery, and false cleanup after revocation.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { connectorAPI } from "../src/connector-api.ts";
import { connectorCycle } from "../src/connector-client.ts";
import { failure } from "../src/hosted-api.ts";
import { workerAPI } from "../src/worker-api.ts";
import { WORKER_PROTOCOL } from "../src/worker-protocol.ts";
import { seal } from "../src/secrets.ts";
import { dispatch } from "../src/dispatch.ts";
import type { WorkerHost, WorkerMachine } from "../src/worker-host.ts";
const f = await enterpriseFixture("private-connectors"),
  storage = await enterpriseStorage();
Object.assign(process.env, {
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_offline",
  CLERK_SECRET_KEY: "sk_test_offline",
  CLERK_WEBHOOK_SIGNING_SECRET: "offline",
});
const user = `user_connector_${randomUUID().replaceAll("-", "")}`;
const server = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = new Request(`http://localhost${req.url}`, {
      method: req.method,
      headers: req.headers as Record<string, string>,
      body: Buffer.concat(chunks),
    });
    const result =
      req.url === "/api/connector"
        ? await connectorAPI(request)
        : await workerAPI(request, req.url!.split("/").at(-1)!);
    res
      .writeHead(result.status, Object.fromEntries(result.headers))
      .end(await result.text());
  } catch (error) {
    const result = failure(error);
    res
      .writeHead(result.status, { "content-type": "application/json" })
      .end(await result.text());
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
try {
  const owner = (
    await f.call(user, "/workspaces", "POST", { name: "Private network" })
  ).data.owner;
  const call = (path: string, method = "GET", body?: unknown) =>
    f.call(user, path, method, body, owner);
  const image = `sha256:${randomBytes(32).toString("hex")}`;
  const target = "http://10.24.0.7:8080";
  const created = await call("/workspace/connectors", "POST", {
    name: "Staging",
    image,
    origins: [target],
    capacity: 1,
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const connector = created.data;
  const heartbeat = {
    installationId: randomUUID(),
    leaseId: randomUUID(),
    image,
    protocol: WORKER_PROTOCOL,
    machines: [],
    absent: [],
  };
  const raw = async (body: unknown, token = connector.token) =>
    fetch(`${origin}/api/connector`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  assert.equal((await raw(heartbeat)).status, 200);
  assert.equal(
    (await raw({ ...heartbeat, installationId: randomUUID() })).status,
    409,
  );
  assert.equal(
    (await raw({ ...heartbeat, leaseId: randomUUID() })).status,
    409,
  );
  assert.equal(
    (
      await (
        await raw({ ...heartbeat, image: `sha256:${"0".repeat(64)}` })
      ).json()
    ).healthy,
    false,
  );
  await raw(heartbeat);
  const project = (
    await call("/projects", "POST", {
      name: "Private staging",
      origin: target,
    })
  ).data;
  const invalid = await call("/agents", "POST", {
    projectId: project.id,
    execution: "local_worker",
    connectorId: connector.id,
    additionalOrigins: ["https://unapproved.example"],
    maxMinutes: 1,
    maxCostCents: 100,
  });
  assert.equal(invalid.status, 403);
  const agent = (
    await call("/agents", "POST", {
      projectId: project.id,
      execution: "local_worker",
      connectorId: connector.id,
      model: "gpt-6.2-sol",
      maxMinutes: 1,
      maxCostCents: 100,
    })
  ).data;
  await f.pool.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
    [owner, seal(`offline-${randomUUID()}`, `${owner}:openai`)],
  );
  for (const name of ["LUX_TARGET_APP", "LUX_TARGET_UNUSED"])
    await f.pool.query(
      "INSERT INTO lux_secrets(owner,project_id,name,value) VALUES($1,$2,$3,$4)",
      [
        owner,
        project.id,
        name,
        seal(`fixture-${name}`, `${owner}:${project.id}:${name}`),
      ],
    );
  const started = await call(`/agents/${agent.id}/runs`, "POST", {});
  assert.equal(started.status, 201, JSON.stringify(started.data));
  const run = started.data;
  assert.equal(run.snapshot.project.allowLocal, true);
  assert.equal((await call(`/projects/${project.id}`)).data.allowLocal, false);
  const machines: WorkerMachine[] = [];
  let creates = 0,
    loseResponse = true;
  let workerToken = "";
  const host: WorkerHost = {
    list: async () => machines.slice(),
    get: async (id) => machines.find((item) => item.id === id) || null,
    create: async (runId, attempt, token) => {
      workerToken = token;
      creates++;
      const machine = {
        id: randomBytes(32).toString("hex"),
        name: runId,
        state: "started",
        config: { metadata: { lux_run: runId, lux_attempt: attempt } },
      };
      machines.push(machine);
      if (loseResponse) {
        loseResponse = false;
        throw new Error("Offline lost creation response");
      }
      return machine;
    },
    destroy: async (machine) => {
      machines.splice(
        machines.findIndex((item) => item.id === machine.id),
        1,
      );
    },
  };
  const state = { installationId: heartbeat.installationId, attempts: [] };
  const client = {
    origin,
    token: connector.token,
    image,
    origins: [target],
    leaseId: heartbeat.leaseId,
    state,
    host,
    save: async () => {
      f.receipts.push({
        stage: "durable-attempt",
        count: state.attempts.length,
      });
    },
  };
  await assert.rejects(() => connectorCycle(client), /lost creation response/);
  const receipt = (
    await f.pool.query("SELECT * FROM lux_jobs WHERE owner=$1 AND run_id=$2", [
      owner,
      run.id,
    ])
  ).rows[0];
  assert.equal(receipt.state, "launching");
  await connectorCycle(client);
  await connectorCycle(client);
  assert.equal(
    creates,
    1,
    "A durable receipt and metadata reconcile a lost response without duplicate compute.",
  );
  const control = await (
    await raw({
      ...heartbeat,
      machines: machines.map((item) => ({
        id: item.id,
        runId: run.id,
        attemptId: receipt.attempt_id,
        state: "started",
      })),
    })
  ).json();
  assert.equal(
    control.assignments[0].token,
    undefined,
    "A new process cannot launch an already claimed allocation on another host.",
  );
  const token = workerToken;
  const rpc = async (runId: string, operation = "bootstrap") =>
    fetch(`${origin}/api/worker/${operation}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        runId,
        requestId: randomUUID(),
        method: "get",
        args: [WORKER_PROTOCOL, "login-credentials-v1"],
      }),
    });
  const boot = await rpc(run.id);
  assert.equal(boot.status, 200);
  const bootData = (await boot.json()).value;
  // Only software credentials and selected API tokens reach a worker.
  assert.deepEqual(bootData.credentials, {});
  assert(!JSON.stringify(bootData).includes("fixture-"));
  assert(!JSON.stringify(bootData).includes("offline-"));
  assert.equal((await rpc(randomUUID())).status, 401);
  assert.equal(
    (
      await call(`/workspace/connectors/${connector.id}`, "PUT", {
        name: "Changed",
        image,
        origins: [target],
        capacity: 1,
      })
    ).status,
    409,
  );
  assert.equal(
    (await call(`/workspace/connectors/${connector.id}`, "DELETE")).status,
    200,
  );
  assert.equal(
    (await rpc(run.id)).status,
    401,
    "Revocation immediately removes worker RPC authority.",
  );
  await connectorCycle(client);
  assert.equal(machines.length, 0);
  const before = (
    await f.pool.query("SELECT state FROM lux_jobs WHERE run_id=$1", [run.id])
  ).rows[0];
  assert.notEqual(
    before.state,
    "retired",
    "A removal command alone is not confirmation.",
  );
  await connectorCycle(client);
  await dispatch(host, undefined, false);
  assert.equal(
    (await f.pool.query("SELECT state FROM lux_jobs WHERE run_id=$1", [run.id]))
      .rows[0].state,
    "retired",
  );
  assert.equal(
    (
      await f.pool.query(
        "SELECT worker_nanos_per_second FROM lux_reservations WHERE run_id=$1",
        [run.id],
      )
    ).rows[0].worker_nanos_per_second,
    "0",
  );
  const second = (
    await call("/workspace/connectors", "POST", {
      name: "Rotation",
      image,
      origins: [target],
    })
  ).data;
  const replacement = await call(
    `/workspace/connectors/${second.id}/rotate`,
    "POST",
    {},
  );
  assert.equal(replacement.status, 200);
  assert.equal((await raw(heartbeat, second.token)).status, 401);
  assert.equal(
    (
      await raw(
        { ...heartbeat, installationId: randomUUID(), leaseId: randomUUID() },
        replacement.data.token,
      )
    ).status,
    200,
  );
  const directory = `${process.env.RUNNER_TEMP || tmpdir()}/connector-cli-${randomUUID()}`;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    const identity = (
      await call("/workspace/connectors", "POST", {
        name: "CLI",
        image,
        origins: [target, "https://recovery.example.test"],
      })
    ).data;
    await writeFile(
      `${directory}/podman`,
      '#!/usr/bin/env node\nif(process.argv[2]!=="ps")process.stdout.write("[]");\n',
      { mode: 0o700 },
    );
    await writeFile(`${directory}/seccomp.json`, "{}");
    const config = `${directory}/connector.json`;
    const exec = promisify(execFile);
    const environment = {
      ...process.env,
      PATH: `${directory}:${process.env.PATH}`,
      LUX_CONNECTOR_TOKEN: identity.token,
    };
    // Follow the checkout instructions. The self-hosted test uses the built CLI.
    const checkout = ["run", "lux", "connector"];
    const initialized = await exec(
      "bun",
      [
        ...checkout,
        "init",
        "--config",
        config,
        "--origin",
        origin,
        "--image",
        image,
        "--seccomp",
        `${directory}/seccomp.json`,
        "--allow-origin",
        target,
      ],
      { env: environment, timeout: 15000 },
    );
    assert.match(
      initialized.stdout,
      /bun run lux connector run --config <file>/,
    );
    assert.equal((await stat(config)).mode & 0o077, 0);
    const before = JSON.parse(await readFile(config, "utf8"));
    const ran = await exec(
      "bun",
      [...checkout, "run", "--config", config, "--once"],
      {
        env: { ...environment, LUX_CONNECTOR_TOKEN: undefined },
        timeout: 15000,
      },
    );
    assert.equal(JSON.parse(ran.stdout.trim()).healthy, true);
    // Simulate losing the first claim response before a local receipt exists.
    const recoveryProject = (
      await call("/projects", "POST", {
        name: "Recovery staging",
        origin: "https://recovery.example.test",
      })
    ).data;
    const recoveryAgent = (
      await call("/agents", "POST", {
        projectId: recoveryProject.id,
        name: "Lost claim",
        model: "gpt-6.2-sol",
        execution: "local_worker",
        connectorId: identity.id,
      })
    ).data;
    const recoveryRun = await call(
      `/agents/${recoveryAgent.id}/runs`,
      "POST",
      {},
    );
    assert.equal(recoveryRun.status, 201, JSON.stringify(recoveryRun.data));
    await f.pool.query(
      "UPDATE lux_connectors SET heartbeat_at=now()-interval '3 minutes' WHERE id=$1",
      [identity.id],
    );
    const claimHeartbeat = {
      installationId: before.installationId,
      leaseId: randomUUID(),
      image,
      protocol: WORKER_PROTOCOL,
      machines: [],
      absent: [],
    };
    const lost = await (await raw(claimHeartbeat, identity.token)).json();
    const attempt = lost.assignments[0];
    assert(attempt.token);
    await f.pool.query(
      "UPDATE lux_connectors SET heartbeat_at=now()-interval '3 minutes' WHERE id=$1",
      [identity.id],
    );
    const recovered = await exec(
      process.execPath,
      [
        "scripts/connector.ts",
        "recover",
        "--config",
        config,
        "--run-id",
        attempt.runId,
        "--attempt-id",
        attempt.attemptId,
      ],
      { env: environment, timeout: 15000 },
    );
    assert.equal(
      JSON.parse(recovered.stdout.trim().split("\n").at(-1)!).assignments,
      1,
    );
    const recoveredJob = (
      await f.pool.query(
        "SELECT * FROM lux_jobs WHERE owner=$1 AND run_id=$2",
        [owner, attempt.runId],
      )
    ).rows[0];
    assert.equal(recoveredJob.connector_machine_state, "destroyed");
    assert.equal(recoveredJob.token_hash, "");
    await dispatch(undefined, undefined, false);
    assert.equal(
      (
        await f.pool.query("SELECT state FROM lux_jobs WHERE run_id=$1", [
          attempt.runId,
        ])
      ).rows[0].state,
      "retired",
    );
    const rotated = (
      await call(`/workspace/connectors/${identity.id}/rotate`, "POST", {})
    ).data;
    await exec("bun", [...checkout, "rotate", "--config", config], {
      env: { ...environment, LUX_CONNECTOR_TOKEN: rotated.token },
      timeout: 15000,
    });
    assert.equal(
      JSON.parse(await readFile(config, "utf8")).installationId,
      before.installationId,
    );
    const upgradedImage = `sha256:${"b".repeat(64)}`;
    await exec(
      process.execPath,
      [
        "scripts/connector.ts",
        "upgrade",
        "--config",
        config,
        "--image",
        upgradedImage,
      ],
      { env: environment, timeout: 15000 },
    );
    assert.equal(
      JSON.parse(await readFile(config, "utf8")).image,
      upgradedImage,
    );
    f.receipts.push({
      stage: "CLI init/run/rotate/upgrade",
      transport: "real outbound HTTP; Podman executable fixture",
      privateConfig: true,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  console.log(
    "Outbound claim, private target validation, isolated credentials, lost-create reconciliation, image and installation gates, revocation and confirmed removal passed.",
  );
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await storage.close();
  await f.close();
}
