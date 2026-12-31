// Failures: a capacity wait reserves paid work, repeated starts duplicate it,
// one company starves another, a revoked/changed request gains automation's
// authority, a connected agent's start is dropped when its short access token
// lapses or survives its connection, retries never stop, cancellation loses a race, or stale compute is
// replaced before its removal is confirmed.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { blockedAccounts, savedAddresses } from "./clerk-accounts.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { PostgresStore } from "../src/postgres.ts";
import { startQueuedRun, processRunAdmissions } from "../src/run-admission.ts";
import { settleReservation } from "../src/account-allowances.ts";
import { seal } from "../src/secrets.ts";
import { authenticateCustomer } from "../src/customer-access.ts";
import { dispatch } from "../src/dispatch.ts";
import { migrate } from "../scripts/migrate.ts";
import type { WorkerMachine } from "../src/worker-host.ts";
const f = await enterpriseFixture("run-admission"),
  storage = await enterpriseStorage();
Object.assign(process.env, {
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_offline",
  CLERK_SECRET_KEY: "sk_test_offline",
  CLERK_WEBHOOK_SIGNING_SECRET: "offline",
});
const admin = `user_queue_${randomUUID().replaceAll("-", "")}`;
try {
  const companies = [];
  for (const name of ["North", "South"]) {
    const owner = (await f.call(admin, "/workspaces", "POST", { name })).data
      .owner;
    const call = (path: string, method = "GET", body?: unknown) =>
      f.call(admin, path, method, body, owner);
    await call("/account", "PUT", { monthlyCents: 200, concurrentRuns: 1 });
    await f.pool.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [owner, seal(`offline-${randomUUID()}`, `${owner}:openai`)],
    );
    const agents = [];
    for (let index = 0; index < 4; index++) {
      const project = (
        await call("/projects", "POST", {
          name: `${name} ${index}`,
          origin: `https://${name.toLowerCase()}-${index}.example.test`,
        })
      ).data;
      agents.push(
        (
          await call("/agents", "POST", {
            projectId: project.id,
            name: `${name} ${index}`,
            maxMinutes: 1,
            maxCostCents: 100,
            model: "gpt-6.2-sol",
          })
        ).data,
      );
    }
    const blocker = await call(`/agents/${agents[0].id}/runs`, "POST", {});
    assert.equal(blocker.status, 201, JSON.stringify(blocker.data));
    companies.push({
      owner,
      call,
      agents,
      blocker: blocker.data,
      store: new PostgresStore(owner, f.pool),
    });
  }
  const north = companies[0]!,
    south = companies[1]!;
  const finish = async (company: typeof north, runId: string) => {
    await company.store.update("run", runId, { state: "stopping" });
    const run = await company.store.update("run", runId, {
      state: "stopped",
      completedAt: new Date().toISOString(),
    });
    await settleReservation(company.store, run.id, run.sessionAttempt!);
  };
  const queuedA = await north.call(
    `/agents/${north.agents[1].id}/runs`,
    "POST",
    { fixPreference: "manual" },
  );
  assert.equal(queuedA.status, 202);
  assert.equal(queuedA.data.fixPreference, "manual");
  assert.equal(queuedA.data.reason, "workspace_capacity");
  assert.equal(
    storage.state.modelReads,
    2,
    "Waiting for workspace capacity does not probe the model provider.",
  );
  assert.equal(
    (await north.call(`/agents/${north.agents[1].id}/runs`, "POST", {})).data
      .id,
    queuedA.data.id,
  );
  assert.equal(
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM lux_reservations WHERE owner=$1",
        [north.owner],
      )
    ).rows[0].n,
    1,
    "Waiting reserves no extra paid allowance.",
  );
  const preflight = await north.call(
    `/agents/${north.agents[1].id}/preflight`,
    "POST",
    {},
  );
  assert.equal(preflight.status, 200);
  assert.equal(preflight.data.ready, true, JSON.stringify(preflight.data));
  assert(
    preflight.data.checks.some(
      (item: { label: string; status: string }) =>
        item.label === "Account allowance" && item.status === "warning",
    ),
  );
  await north.call(`/agents/${north.agents[2].id}/runs`, "POST", {});
  await south.call(`/agents/${south.agents[1].id}/runs`, "POST", {});
  await finish(north, north.blocker.id);
  await finish(south, south.blocker.id);
  await Promise.all([processRunAdmissions(2), processRunAdmissions(2)]);
  for (const company of companies) {
    assert.equal(
      (await company.store.list("run")).filter(
        (run) => run.agentId === company.agents[1].id,
      ).length,
      1,
    );
  }
  assert.equal(
    (await north.store.list("run")).find(
      (run) => run.agentId === north.agents[1].id,
    )?.fixPreference,
    "manual",
  );
  assert((await north.store.get("agent", north.agents[2].id)).queuedStart);
  assert.equal(
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM lux_workspace_audit WHERE owner=$1 AND action='run.admission.admitted'",
        [north.owner],
      )
    ).rows[0].n,
    1,
  );
  await north.call(`/agents/${north.agents[2].id}/queued-start`, "DELETE");
  assert.equal(
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM lux_run_admissions WHERE owner=$1",
        [north.owner],
      )
    ).rows[0].n,
    0,
  );
  // A pending human start cannot be reassigned to company automation.
  const human = `user_offboard_${randomUUID().replaceAll("-", "")}`;
  const invitation = (
    await north.call("/workspace/invitations", "POST", {
      email: `${human}@example.test`,
      role: "operator",
    })
  ).data;
  await f.call(human, "/workspace/invitations/accept", "POST", {
    token: invitation.token,
  });
  assert.equal(
    (
      await f.call(
        human,
        `/agents/${north.agents[2].id}/runs`,
        "POST",
        {},
        north.owner,
      )
    ).status,
    202,
  );
  const member = (
    await f.pool.query(
      "SELECT id FROM lux_workspace_members WHERE owner=$1 AND actor=$2",
      [north.owner, `clerk:${human}`],
    )
  ).rows[0].id;
  await north.call(`/workspace/members/${member}`, "PATCH", { role: "viewer" });
  await startQueuedRun(north.store, north.agents[2].id);
  assert.equal(
    (await north.store.get("agent", north.agents[2].id)).queuedStart,
    undefined,
  );
  assert.match(
    (await north.store.get("agent", north.agents[2].id)).queuedStartError!,
    /role|access/i,
  );
  const service = (
    await north.call("/workspace/service-accounts", "POST", {
      name: "CI",
      role: "operator",
    })
  ).data;
  const issued = (
    await north.call(
      `/workspace/service-accounts/${service.id}/tokens`,
      "POST",
      { name: "Queue", scopes: ["read", "run"], expiresInDays: 1 },
    )
  ).data;
  const access = await authenticateCustomer(
    new Request("http://localhost/api/v1", {
      headers: { authorization: `Bearer ${issued.token}` },
    }),
  );
  assert.equal(
    (
      await f.call(
        admin,
        `/agents/${north.agents[2].id}/runs`,
        "POST",
        {},
        north.owner,
        access,
      )
    ).status,
    202,
  );
  await north.call(`/tokens/${issued.id}`, "DELETE");
  await startQueuedRun(north.store, north.agents[2].id);
  assert.match(
    (await north.store.get("agent", north.agents[2].id)).queuedStartError!,
    /revoked/i,
  );
  // A connected agent's access token lasts minutes and is replaced in place. The
  // wait outlives it, so only the connection decides whether the start is allowed.
  const connectionId = randomUUID();
  const reconnect = () =>
    f.pool.query(
      `INSERT INTO lux_agent_connections(id,owner,name,client_hash,redirect_uri,resource,scopes,consent_hash,challenge,code_expires_at,access_expires_at,expires_at)
       VALUES($1,$2,'Agent','client','http://localhost','http://localhost/mcp','{read,run}',$3,'challenge',now(),now()+interval '15 minutes',now()+interval '30 days')
       ON CONFLICT(id) DO UPDATE SET scopes='{read,run}',revoked_at=NULL,access_expires_at=excluded.access_expires_at,expires_at=excluded.expires_at`,
      [connectionId, `clerk:${admin}`, randomUUID()],
    );
  const queueFromAgent = async () => {
    await reconnect();
    const queued = await f.call(
      admin,
      `/agents/${north.agents[2].id}/runs`,
      "POST",
      {},
      north.owner,
      {
        id: connectionId,
        owner: `clerk:${admin}`,
        scopes: ["read", "run"],
        kind: "oauth",
      },
    );
    assert.equal(queued.status, 202, JSON.stringify(queued.data));
  };
  const afterChange = async (change: string) => {
    await f.pool.query(
      `UPDATE lux_agent_connections SET ${change} WHERE id=$1`,
      [connectionId],
    );
    await startQueuedRun(north.store, north.agents[2].id);
    return north.store.get("agent", north.agents[2].id);
  };
  await queueFromAgent();
  const waited = await afterChange(
    "access_expires_at=now()-interval '1 second'",
  );
  assert.equal(waited.queuedStartError, undefined);
  assert(
    waited.queuedStart,
    "An expired access token keeps the start waiting.",
  );
  for (const [change, reason] of [
    ["revoked_at=now()", /revoked/i],
    ["expires_at=now()-interval '1 second'", /expired/i],
    ["scopes='{read}'", /cannot run agents/i],
  ] as const) {
    await queueFromAgent();
    const ended = await afterChange(change);
    assert.equal(ended.queuedStart, undefined, change);
    assert.match(ended.queuedStartError!, reason);
  }
  await queueFromAgent();
  for (let outage = 0; outage < 5; outage++) {
    savedAddresses.set(admin, "unavailable");
    try {
      await startQueuedRun(north.store, north.agents[2].id);
      assert.equal(
        (await north.store.get("agent", north.agents[2].id)).queuedStart
          ?.reason,
        "retry",
      );
    } finally {
      savedAddresses.delete(admin);
    }
    await startQueuedRun(north.store, north.agents[2].id);
    assert.equal(
      (await north.store.get("agent", north.agents[2].id)).queuedStart?.reason,
      "workspace_capacity",
    );
  }
  await north.call(`/agents/${north.agents[2].id}/queued-start`, "DELETE");
  await queueFromAgent();
  blockedAccounts.add(admin);
  try {
    await startQueuedRun(north.store, north.agents[2].id);
    const ended = await north.store.get("agent", north.agents[2].id);
    assert.equal(ended.queuedStart, undefined);
    assert.match(ended.queuedStartError!, /account access is disabled/i);
  } finally {
    blockedAccounts.delete(admin);
  }
  assert.equal(
    (await north.call(`/agents/${north.agents[2].id}/runs`, "POST", {})).status,
    202,
  );
  await north.call(`/agents/${north.agents[2].id}`, "PATCH", {
    task: "A changed assignment",
  });
  await startQueuedRun(north.store, north.agents[2].id);
  assert.match(
    (await north.store.get("agent", north.agents[2].id)).queuedStartError!,
    /settings changed/i,
  );
  assert.equal(
    (await north.call(`/agents/${north.agents[2].id}/runs`, "POST", {})).status,
    202,
  );
  await f.pool.query(
    "UPDATE lux_run_admissions SET requested_at=now()-interval '26 hours' WHERE owner=$1",
    [north.owner],
  );
  await startQueuedRun(north.store, north.agents[2].id);
  assert.match(
    (await north.store.get("agent", north.agents[2].id)).queuedStartError!,
    /expired/,
  );
  // Provider discovery failures retry with no allocation and stop after five.
  await north.call(`/agents/${north.agents[2].id}/runs`, "POST", {});
  const activeNorth = (await north.store.list("run")).find(
    (run) => run.agentId === north.agents[1].id,
  )!;
  await finish(north, activeNorth.id);
  const upstream = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (
      request.url.includes("api.openai.com") &&
      request.url.includes("/models/")
    )
      return Response.json(
        { error: { message: "Offline outage" } },
        { status: 503 },
      );
    return upstream(input, init);
  };
  try {
    for (let attempt = 0; attempt < 5; attempt++)
      await startQueuedRun(north.store, north.agents[2].id);
  } finally {
    globalThis.fetch = upstream;
  }
  assert.equal(
    (await north.store.get("agent", north.agents[2].id)).queuedStart,
    undefined,
  );
  assert.match(
    (await north.store.get("agent", north.agents[2].id)).queuedStartError!,
    /five attempts/,
  );
  assert.equal(
    (await north.store.list("run")).filter(
      (run) => run.agentId === north.agents[2].id,
    ).length,
    0,
  );
  // Stale workers use the existing destroy-and-reconcile path, never replacement.
  Object.assign(process.env, {
    LUX_RUNTIME: "local",
    LUX_LOCAL_INSTANCE: `lux-local-${"a".repeat(16)}`,
    LUX_WORKER_IMAGE: `sha256:${"b".repeat(64)}`,
    LUX_WORKER_ORIGIN: "http://host.containers.internal:3100",
    LUX_WORKER_SECCOMP: "/offline/chromium.json",
  });
  await north.call(`/agents/${north.agents[3].id}`, "PATCH", {
    execution: "local_worker",
  });
  const worker = await north.call(
    `/agents/${north.agents[3].id}/runs`,
    "POST",
    {},
  );
  assert.equal(worker.status, 201, JSON.stringify(worker.data));
  const job = (
    await f.pool.query(
      "UPDATE lux_jobs SET state='active',started_at=now()-interval '10 minutes',heartbeat_at=now()-interval '10 minutes',rpc_window=now()-interval '10 minutes',machine_id=$3 WHERE owner=$1 AND run_id=$2 RETURNING *",
      [north.owner, worker.data.id, "a".repeat(64)],
    )
  ).rows[0];
  let machine: WorkerMachine | null = {
      id: job.machine_id,
      name: "offline",
      state: "started",
      config: {
        metadata: { lux_run: worker.data.id, lux_attempt: job.attempt_id },
      },
    },
    destroys = 0;
  await dispatch(
    {
      list: async () => (machine ? [machine] : []),
      get: async () => machine,
      create: async () => {
        throw new Error("Stale work must never launch a replacement.");
      },
      destroy: async () => {
        destroys++;
        machine = null;
      },
    },
    undefined,
    false,
  );
  const retired = (
    await f.pool.query(
      "SELECT state,token_hash FROM lux_jobs WHERE owner=$1 AND run_id=$2",
      [north.owner, worker.data.id],
    )
  ).rows[0];
  assert.equal(retired.state, "retired");
  assert.equal(retired.token_hash, "");
  assert.equal(destroys, 1);
  // A personal queued start saved before durable admission keeps waiting and
  // starts under its owner's own authority.
  const personal = `user_queue_personal_${randomUUID().replaceAll("-", "")}`;
  const personalOwner = `clerk:${personal}`;
  const personalCall = (path: string, method = "GET", body?: unknown) =>
    f.call(personal, path, method, body);
  await personalCall("/account", "PUT", {
    monthlyCents: 200,
    concurrentRuns: 1,
  });
  await f.pool.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
    [personalOwner, seal(`offline-${randomUUID()}`, `${personalOwner}:openai`)],
  );
  const personalProject = (
    await personalCall("/projects", "POST", {
      name: "Personal",
      origin: "https://personal.example.test",
    })
  ).data;
  const personalAgent = (
    await personalCall("/agents", "POST", {
      projectId: personalProject.id,
      name: "Personal",
      maxMinutes: 1,
      maxCostCents: 100,
      model: "gpt-6.2-sol",
    })
  ).data;
  await f.pool.query("DELETE FROM lux_migrations WHERE version=61");
  await f.pool.query("DROP TABLE lux_run_admissions");
  await f.pool.query(
    `UPDATE lux_records SET data=data||jsonb_build_object('queuedStart',jsonb_build_object(
      'requestedAt',to_jsonb(now()),'source','web','waitingForAgentName','Earlier run'))
     WHERE owner=$1 AND kind='agent' AND id=$2`,
    [personalOwner, personalAgent.id],
  );
  await migrate(f.pool);
  const legacy = (await personalCall(`/agents/${personalAgent.id}`)).data;
  assert.equal(legacy.queuedStart?.waitingForAgentName, "Earlier run");
  assert.equal(legacy.queuedStartError, undefined);
  await processRunAdmissions(5);
  await processRunAdmissions(5);
  const personalStore = new PostgresStore(personalOwner, f.pool);
  assert.equal(
    (await personalStore.list("run")).filter(
      (run) => run.agentId === personalAgent.id,
    ).length,
    1,
    "The legacy personal start must run once.",
  );
  assert.equal(
    (await personalStore.get("agent", personalAgent.id)).queuedStart,
    undefined,
  );
  // A person's own API token has no service account. Its start waits too, and
  // runs once there is room.
  const token = (
    await personalCall("/tokens", "POST", {
      name: "Own",
      scopes: ["read", "run"],
      expiresInDays: 1,
    })
  ).data;
  const next = (
    await personalCall("/agents", "POST", {
      projectId: personalProject.id,
      name: "Next",
      maxMinutes: 1,
      maxCostCents: 100,
      model: "gpt-6.2-sol",
    })
  ).data;
  const waiting = await f.call(
    personal,
    `/agents/${next.id}/runs`,
    "POST",
    {},
    undefined,
    await authenticateCustomer(
      new Request("http://localhost/api/v1", {
        headers: { authorization: `Bearer ${token.token}` },
      }),
    ),
  );
  assert.equal(waiting.status, 202, JSON.stringify(waiting.data));
  assert((await personalStore.get("agent", next.id)).queuedStart);
  const [earlier] = await personalStore.list("run");
  await personalStore.update("run", earlier!.id, { state: "stopping" });
  await personalStore.update("run", earlier!.id, {
    state: "stopped",
    completedAt: new Date().toISOString(),
  });
  await settleReservation(personalStore, earlier!.id, earlier!.sessionAttempt!);
  await startQueuedRun(personalStore, next.id);
  assert.equal(
    (await personalStore.list("run")).filter((run) => run.agentId === next.id)
      .length,
    1,
    (await personalStore.get("agent", next.id)).queuedStartError,
  );
  console.log(
    "Capacity admission, tenant fairness, concurrent sweeps, original authority, cancellation, changed settings, expiry, bounded retries, stale-worker cleanup and legacy personal starts passed.",
  );
} finally {
  await storage.close();
  await f.close();
}
