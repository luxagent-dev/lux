// Failures: forged or replayed webhooks, out-of-order role/deletion events,
// local invitation bypass, unknown role elevation, missed deprovision events,
// and cross-organization membership must not grant access.
import assert from "node:assert/strict";
import { randomUUID, createHmac } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
const user = `user_directory_${randomUUID().replaceAll("-", "")}`;
process.env.CLERK_SECRET_KEY = "sk_test_offline_fixture";
process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = "pk_test_offline";
process.env.LUX_OPERATOR_USER_IDS = user;
process.env.CLERK_WEBHOOK_SIGNING_SECRET = `whsec_${Buffer.alloc(32, 3).toString("base64")}`;
const { nativeIdentityFixture } = await import("./enterprise-identity.ts");
const native = nativeIdentityFixture(user);
const { enterpriseFixture } = await import("./enterprise-fixture.ts");
const { enterpriseStorage } = await import("./enterprise-storage.ts");
const { PostgresStore } = await import("../src/postgres.ts");
const { startScheduled } = await import("./scheduled-start.ts");
const { clerkWebhook } = await import("../src/clerk-webhook.ts");
const { digest, seal } = await import("../src/secrets.ts");
const f = await enterpriseFixture("directory");
const storage = await enterpriseStorage();
const publish = async (type: string, id = randomUUID(), signature = true) => {
  const body = JSON.stringify({
    type,
    data: {
      organization: { id: "org_fixture" },
      public_user_data: { user_id: user },
      id: user,
    },
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", Buffer.alloc(32, 3))
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  return clerkWebhook(
    new Request("https://lux.example.test/api/clerk-webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "svix-id": id,
        "svix-timestamp": timestamp,
        "svix-signature": `v1,${signature ? sig : "bad"}`,
      },
      body,
    }),
  );
};
try {
  const { directorySchedules } = await import("./directory-schedules.ts");
  await directorySchedules(user, native.state);
  const owner = (
    await f.call(user, "/workspaces", "POST", { name: "Directory" })
  ).data.owner;
  native.state.connectionOwner = owner;
  await f.call(user, "/operator/workspace-sso", "PUT", {
    workspace: owner,
    organizationId: "org_fixture",
    connectionId: "ent_fixture",
    reason: "Verified customer directory setup",
  });
  await f.call(user, "/workspace/sso", "PUT", { required: true }, owner);
  native.state.sessionCreated = Date.now() + 1000;
  const call = (path: string, method = "GET", body?: unknown) =>
    f.call(user, path, method, body, owner, undefined, {}, "sess_fixture");
  assert.equal(
    (
      await call("/workspace/directory", "PUT", {
        enabled: true,
        roles: { "org:admin": "admin", "org:member": "viewer" },
      })
    ).status,
    200,
  );

  const store = new PostgresStore(owner, f.pool);
  const project = await call("/projects", "POST", {
    origin: "https://directory.example.test",
  });
  const account = await call("/workspace/service-accounts", "POST", {
    name: "Checks",
    role: "operator",
  });
  const scheduled = await call("/agents", "POST", {
    projectId: project.data.id,
    automationId: account.data.id,
    cronExpression: "0 * * * *",
    maxCostCents: 100,
  });
  assert.equal(scheduled.status, 201);
  const due = await store.update("agent", scheduled.data.id, {
    nextRunAt: Date.now() - 1000,
  });
  await store.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
    [owner, seal("offline", `${owner}:openai`)],
  );
  // Hold a valid membership response past the lookup deadline. Without the
  // deadline the guard releases it and the schedule starts, failing the test.
  const { withAutomationDispatch } =
    await import("../src/automation-grants.ts");
  await withAutomationDispatch(async () => {
    const before = native.state.clerkRequests;
    let guard: ReturnType<typeof setTimeout> | undefined;
    native.state.waitForMembership = () =>
      new Promise<void>((resolve) => {
        guard = setTimeout(resolve, 3000);
      });
    try {
      await assert.rejects(startScheduled(store, due.id), { status: 503 });
    } finally {
      clearTimeout(guard);
      native.state.waitForMembership = undefined;
    }
    // A second start in this tick must not wait on the same directory.
    await assert.rejects(startScheduled(store, due.id), { status: 503 });
    assert.equal(native.state.clerkRequests - before, 1);
    assert.deepEqual(await store.get("agent", due.id), due);
    assert.deepEqual(await store.list("run"), []);
  });
  // Fail first at dispatch, then during admission. Neither consumes the run.
  for (const after of [0, 1]) {
    native.state.membershipFailureAfter = after;
    await assert.rejects(startScheduled(store, due.id), { status: 503 });
    assert.deepEqual(await store.get("agent", due.id), due);
    assert.equal((await store.list("run")).length, 0);
  }
  native.state.membershipFailureAfter = undefined;
  native.state.deprovisioned = "unknown";
  await assert.rejects(startScheduled(store, due.id), { status: 503 });
  assert.deepEqual(await store.get("agent", due.id), due);
  assert.equal((await store.list("run")).length, 0);
  native.state.deprovisioned = false;
  // Losing permission between the two fresh checks must prevent admission.
  let checks = 0;
  native.state.waitForMembership = async () => {
    if (++checks === 2) native.state.membershipRole = "org:member";
  };
  await startScheduled(store, due.id);
  assert.equal(checks, 2);
  assert.equal((await store.get("agent", due.id)).nextRunAt, undefined);
  assert.equal((await store.list("run")).length, 0);
  native.state.waitForMembership = undefined;
  native.state.membershipRole = "org:admin";
  await store.update("agent", due.id, {
    cronExpression: due.cronExpression,
    nextRunAt: due.nextRunAt,
    scheduleDisabledReason: undefined,
  });
  await startScheduled(store, due.id);
  assert.deepEqual(
    (await store.list("run")).map((run) => run.startedBy),
    [`service:${account.data.id}`],
  );
  await store.update("agent", due.id, { nextRunAt: Date.now() - 1000 });
  native.state.membershipRole = "org:member";
  await startScheduled(store, due.id);
  const disabled = await store.get("agent", due.id);
  assert.equal(disabled.cronExpression, undefined);
  assert.equal(disabled.nextRunAt, undefined);
  assert.equal((await store.list("run")).length, 1);
  assert.match(
    disabled.scheduleDisabledReason!,
    /administrator.*save.*schedule/i,
  );
  native.state.membershipRole = "org:admin";

  // A full batch stays due throughout the outage. The next tick must
  // reach a later cron in another workspace before its time is missed.
  const { queuedSchedules } = await import("../src/dispatch.ts");
  const { captureScheduleWaits } = await import("../src/schedule-waits.ts");
  const blocked = `workspace:${randomUUID()}`;
  const other = `workspace:${randomUUID()}`;
  const later = randomUUID();
  for (const owner of [blocked, other])
    await store.query(
      "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Offline','clerk:user_batch')",
      [owner],
    );
  await store.query(
    `INSERT INTO lux_records(owner,kind,id,data)
     SELECT $1,'agent',gen_random_uuid(),$2::jsonb FROM generate_series(1,20)
     UNION ALL SELECT $3,'agent',$4::uuid,$5::jsonb`,
    [
      blocked,
      { cronExpression: due.cronExpression, nextRunAt: due.nextRunAt },
      other,
      later,
      { cronExpression: "0 * * * *", nextRunAt: Date.now() - 1 },
    ],
  );
  for (let tick = 0; tick < 2; tick++) {
    const captured = Date.now();
    await captureScheduleWaits(store, captured);
    const rows = await queuedSchedules(captured);
    assert.equal(rows.length, 20);
    // One turn for each of the two workspaces, then the rest.
    assert.ok(rows.slice(0, 2).some((row) => row.id === later));
  }
  await store.query("DELETE FROM lux_records WHERE owner IN ($1,$2)", [
    blocked,
    other,
  ]);
  await store.query("DELETE FROM lux_workspaces WHERE owner IN ($1,$2)", [
    blocked,
    other,
  ]);

  const { directoryAutomation } = await import("./directory-automation.ts");
  await directoryAutomation(store, native.state);

  // A removal that was authorized while membership was manual has to respect
  // directory activation that commits while it waits for the workspace lock.
  assert.equal(
    (
      await call("/workspace/directory", "PUT", {
        enabled: false,
        roles: { "org:admin": "admin", "org:member": "viewer" },
      })
    ).status,
    200,
  );
  const pendingMember = randomUUID();
  await f.pool.query(
    "INSERT INTO lux_workspace_members(id,owner,actor,email,role) VALUES($1,$2,$3,$4,'viewer')",
    [
      pendingMember,
      owner,
      "clerk:directory_fixture_member",
      "member@example.test",
    ],
  );
  const activation = await f.pool.connect();
  await activation.query("BEGIN");
  await activation.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
    [owner],
  );
  const removal = call(`/workspace/members/${pendingMember}`, "DELETE");
  let committed = false;
  try {
    let waiting = false;
    for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
      waiting = Boolean(
        (
          await activation.query(
            "SELECT 1 FROM pg_stat_activity WHERE wait_event='advisory' AND pg_backend_pid()=ANY(pg_blocking_pids(pid))",
          )
        ).rowCount,
      );
      if (!waiting) await delay(20);
    }
    assert(waiting, "The removal must be waiting for the workspace lock.");
    await activation.query(
      "UPDATE lux_workspace_directory SET enabled=true,revision=$2 WHERE owner=$1",
      [owner, randomUUID()],
    );
    await activation.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) await activation.query("ROLLBACK");
    activation.release();
    await removal;
  }
  assert.equal((await removal).status, 409);
  assert.equal(
    (
      await f.pool.query(
        "SELECT revoked_at FROM lux_workspace_members WHERE owner=$1 AND id=$2",
        [owner, pendingMember],
      )
    ).rows[0].revoked_at,
    null,
  );
  await f.pool.query(
    "DELETE FROM lux_workspace_members WHERE owner=$1 AND id=$2",
    [owner, pendingMember],
  );
  assert.equal(
    (
      await call("/workspace/invitations", "POST", {
        email: "new@example.test",
      })
    ).status,
    409,
  );
  assert.equal(
    (await publish("organizationMembership.updated", randomUUID(), false))
      .status,
    400,
  );
  const event = randomUUID();
  assert.equal(
    (await publish("organizationMembership.updated", event)).status,
    200,
  );
  assert.equal(
    (await publish("organizationMembership.updated", event)).status,
    200,
  );
  await f.pool.query(
    "DELETE FROM lux_workspace_members WHERE owner=$1 AND actor=$2",
    [owner, `clerk:${user}`],
  );
  native.state.primaryVerified = false;
  assert.equal((await publish("organizationMembership.created")).status, 200);
  assert.equal(
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM lux_workspace_members WHERE owner=$1",
        [owner],
      )
    ).rows[0].n,
    1,
  );
  assert.equal((await call("/projects")).status, 403);
  native.state.primaryVerified = true;
  native.state.membershipRole = "org:member";
  // No webhook yet: native role still wins over the stored administrator role.
  assert.equal(
    (
      await call("/projects", "POST", {
        name: "Denied",
        origin: "https://example.test",
      })
    ).status,
    403,
  );
  // Invitations end when the directory takes the right to invite away, and
  // stay ended if the company later manages its members itself.
  const openInvitations = async () =>
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM lux_workspace_invitations WHERE owner=$1 AND revoked_at IS NULL",
        [owner],
      )
    ).rows[0].n;
  const invite = (sender = `clerk:${user}`, email = "new@example.test") =>
    f.pool.query(
      "INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role) VALUES($1,$2,$5,$4,$3,now()+interval '7 days','admin')",
      [randomUUID(), owner, sender, randomUUID(), email],
    );
  await invite();
  const service = (
    await f.pool.query(
      "UPDATE lux_workspace_service_accounts SET role='admin' WHERE owner=$1 RETURNING id",
      [owner],
    )
  ).rows[0].id;
  await f.pool.query(
    "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at,service_account_id,issuance_key) SELECT gen_random_uuid(),$1,scope,gen_random_uuid(),ARRAY[scope],now()+interval '1 day',$2,$3||':'||scope FROM unnest('{admin,read}'::text[]) scope",
    [owner, service, digest(`clerk:${user}`)],
  );
  assert.equal((await publish("organizationMembership.updated")).status, 200);
  assert.equal(await openInvitations(), 0);
  assert.deepEqual(
    (
      await f.pool.query(
        "SELECT name FROM lux_customer_tokens WHERE owner=$1 AND revoked_at IS NULL",
        [owner],
      )
    ).rows,
    [{ name: "read" }],
  );
  assert.equal((await call("/projects")).status, 200);
  // From someone else, to the person who leaves.
  await invite("clerk:user_other", `${user}@example.test`);
  // To a second address.
  native.state.otherAddress = "somebody@example.test";
  await invite("clerk:user_other", native.state.otherAddress);
  native.state.membershipRole = null;
  // A stale creation event cannot regrant a removed directory member.
  assert.equal((await publish("organizationMembership.created")).status, 200);
  assert.equal(await openInvitations(), 1);
  native.state.otherAddress = "";
  assert.equal((await call("/projects")).status, 403);
  assert.equal(
    (
      await f.pool.query(
        "SELECT revoked_at FROM lux_workspace_members WHERE owner=$1 AND actor=$2",
        [owner, `clerk:${user}`],
      )
    ).rows[0].revoked_at instanceof Date,
    true,
  );
  native.state.membershipRole = "org:admin";
  assert.equal((await publish("organizationMembership.created")).status, 200);
  assert.equal((await call("/projects")).status, 200);
  native.state.deprovisioned = true;
  // A directory event applies at once.
  assert.equal((await publish("user.updated")).status, 200);
  assert.equal((await call("/projects")).status, 403);
  native.state.deprovisioned = false;
  assert.equal((await publish("user.updated")).status, 200);
  assert.equal((await call("/projects")).status, 200);
  // Without an event, a Clerk change applies once the one-minute check expires.
  native.state.deprovisioned = true;
  const realNow = Date.now;
  Date.now = () => realNow() + 61000;
  try {
    assert.equal((await call("/projects")).status, 403);
  } finally {
    Date.now = realNow;
  }
  console.log(
    "Signed directory events, role mapping, replay safety, stale-event protection, and deprovision denial passed.",
  );
} finally {
  await storage.close();
  native.close();
  await f.close();
}
