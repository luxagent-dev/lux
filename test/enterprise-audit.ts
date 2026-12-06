// Failure cases: mutation commits without its audit event, values leak into
// events, another workspace reads/export events, delivery loses or duplicates
// event identity, or destination failures create an unbounded retry loop.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import {
  AUDIT_BATCH_SIZE,
  deliverAuditStreams,
  pruneWorkspaceAudit,
} from "../src/workspace-audit.ts";

const f = await enterpriseFixture("audit");
const user = `user_audit_${randomUUID().replaceAll("-", "")}`;
try {
  const owner = (await f.call(user, "/workspaces", "POST", { name: "Audit" }))
    .data.owner;
  const other = (await f.call(user, "/workspaces", "POST", { name: "Other" }))
    .data.owner;
  const project = (
    await f.call(
      user,
      "/projects",
      "POST",
      { name: "Sensitive customer name", origin: "https://example.test" },
      owner,
    )
  ).data;
  const credentials = { username: randomUUID(), password: randomUUID() };
  assert.equal(
    (
      await f.call(
        user,
        `/projects/${project.id}/login-credentials`,
        "PUT",
        credentials,
        owner,
      )
    ).status,
    200,
  );
  const audit = await f.call(user, "/workspace/audit", "GET", undefined, owner);
  assert.equal(audit.status, 200);
  assert(
    audit.data.events.some(
      (event: { action: string }) => event.action === "POST /projects",
    ),
  );
  assert(!JSON.stringify(audit.data).includes(credentials.password));
  assert(!JSON.stringify(audit.data).includes(credentials.username));
  assert(!JSON.stringify(audit.data).includes("Sensitive customer name"));
  const readCount = (
    await f.pool.query(
      "SELECT count(*)::int AS n FROM lux_workspace_audit WHERE owner=$1",
      [owner],
    )
  ).rows[0].n;
  await f.call(user, "/state", "GET", undefined, owner);
  await f.call(user, "/state", "GET", undefined, owner);
  assert.equal(
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM lux_workspace_audit WHERE owner=$1",
        [owner],
      )
    ).rows[0].n,
    readCount,
    "Read-only workspace polling must not generate audit mutations.",
  );
  const firstPage = (
    await f.call(
      user,
      "/workspace/audit?direction=backward&limit=2",
      "GET",
      undefined,
      owner,
    )
  ).data;
  assert(firstPage.nextCursor);
  const secondPage = (
    await f.call(
      user,
      `/workspace/audit?direction=backward&limit=2&cursor=${firstPage.nextCursor}`,
      "GET",
      undefined,
      owner,
    )
  ).data;
  const ids = [...firstPage.events, ...secondPage.events].map(
    (event: { id: string }) => event.id,
  );
  assert.equal(new Set(ids).size, ids.length);
  const filtered = (
    await f.call(
      user,
      "/workspace/audit?action=POST%20%2Fprojects",
      "GET",
      undefined,
      owner,
    )
  ).data;
  assert.equal(filtered.events.length, 1);
  assert(
    filtered.events[0].resources.some(
      (resource: { id: string }) => resource.id === project.id,
    ),
  );
  const viewer = `user_audit_viewer_${randomUUID().replaceAll("-", "")}`;
  const invite = (
    await f.call(
      user,
      "/workspace/invitations",
      "POST",
      { email: `${viewer}@example.test`, role: "viewer" },
      owner,
    )
  ).data;
  await f.call(viewer, "/workspace/invitations/accept", "POST", {
    token: invite.token,
  });
  assert.equal(
    (
      await f.call(
        viewer,
        "/projects",
        "POST",
        { name: "Denied", origin: "https://example.test" },
        owner,
      )
    ).status,
    403,
  );
  const denied = (
    await f.call(
      user,
      `/workspace/audit?actor=clerk:${viewer}`,
      "GET",
      undefined,
      owner,
    )
  ).data;
  assert(
    denied.events.some(
      (event: { outcome: string }) => event.outcome === "denied",
    ),
  );
  const otherAudit = await f.call(
    user,
    "/workspace/audit",
    "GET",
    undefined,
    other,
  );
  assert(
    !otherAudit.data.events.some(
      (event: { owner: string }) => event.owner === owner,
    ),
  );
  const exported = await f.call(
    user,
    "/workspace/audit/export",
    "GET",
    undefined,
    owner,
  );
  assert.equal(exported.status, 200);
  assert.match(exported.response.headers.get("content-type")!, /ndjson/);
  const before = (
    await f.pool.query(
      "SELECT count(*)::int AS n FROM lux_records WHERE owner=$1 AND kind='project'",
      [owner],
    )
  ).rows[0].n;
  await f.pool.query(
    "CREATE FUNCTION audit_failure_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='POST /projects' THEN RAISE EXCEPTION 'fixture audit unavailable'; END IF; RETURN NEW; END $$",
  );
  await f.pool.query(
    "CREATE TRIGGER audit_failure_fixture BEFORE INSERT ON lux_workspace_audit FOR EACH ROW EXECUTE FUNCTION audit_failure_fixture()",
  );
  assert.equal(
    (
      await f.call(
        user,
        "/projects",
        "POST",
        { name: "Must roll back", origin: "https://rollback.test" },
        owner,
      )
    ).status,
    500,
  );
  assert.equal(
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM lux_records WHERE owner=$1 AND kind='project'",
        [owner],
      )
    ).rows[0].n,
    before,
  );
  await f.pool.query(
    "DROP TRIGGER audit_failure_fixture ON lux_workspace_audit",
  );
  const secret = "fixture-audit-secret-at-least-32-characters";
  assert.equal(
    (
      await f.call(
        user,
        "/workspace/audit/stream",
        "PUT",
        { url: "https://logs.example.test/audit", secret },
        owner,
      )
    ).status,
    200,
  );
  let delivered: string[] = [];
  const send = async (
    _url: string,
    options: { body?: string | Buffer; headers?: Record<string, string> },
  ) => {
    const body = String(options.body);
    const timestamp = options.headers!["x-lux-timestamp"]!;
    assert.equal(
      options.headers!["x-lux-signature"],
      createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex"),
    );
    delivered = JSON.parse(body).events.map(
      (event: { id: string }) => event.id,
    );
    return { status: 202, headers: {}, bytes: Buffer.alloc(0), cookies: [] };
  };
  await deliverAuditStreams(1, Date.now() + 10000, send);
  assert(delivered.length > 0);
  const current = await f.call(
    user,
    "/workspace/audit/stream",
    "GET",
    undefined,
    owner,
  );
  assert.equal(current.data.cursor, delivered.at(-1));
  const lastDelivered = [...delivered];
  delivered = [];
  await deliverAuditStreams(1, Date.now() + 10000, send);
  assert(delivered.every((id) => !lastDelivered.includes(id)));
  await f.call(
    user,
    "/workspace",
    "PUT",
    { name: "Concurrent delivery" },
    owner,
  );
  await f.pool.query(
    "UPDATE lux_workspace_audit_streams SET next_attempt_at=now() WHERE owner=$1",
    [owner],
  );
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let deliveries = 0;
  const first = deliverAuditStreams(
    1,
    Date.now() + 10000,
    async (url, options) => {
      deliveries++;
      started();
      await released;
      return send(url, options);
    },
  );
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      entered,
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("Delivery did not acquire its lease.")),
          3000,
        );
      }),
    ]);
    await deliverAuditStreams(1, Date.now() + 10000, async (url, options) => {
      deliveries++;
      return send(url, options);
    });
    assert.equal(
      deliveries,
      1,
      "Competing workers must not deliver the same leased batch.",
    );
  } finally {
    if (timeout) clearTimeout(timeout);
    release();
    await first;
  }
  // A large backlog drains in one cron pass instead of one batch per minute.
  await f.pool.query(
    `INSERT INTO lux_workspace_audit(owner,actor,action,outcome)
     SELECT $1,'clerk:backlog','PUT /workspace','succeeded' FROM generate_series(1,$2::int)`,
    [owner, AUDIT_BATCH_SIZE * 2 + 7],
  );
  await f.pool.query(
    "UPDATE lux_workspace_audit_streams SET next_attempt_at=now(),lease_until=NULL WHERE owner=$1",
    [owner],
  );
  let backlogBatches = 0;
  await deliverAuditStreams(5, Date.now() + 10000, async (url, options) => {
    backlogBatches++;
    return send(url, options);
  });
  const newest = (
    await f.pool.query(
      "SELECT max(id)::text AS id FROM lux_workspace_audit WHERE owner=$1",
      [owner],
    )
  ).rows[0].id;
  const drained = await f.call(
    user,
    "/workspace/audit/stream",
    "GET",
    undefined,
    owner,
  );
  assert.equal(drained.data.cursor, newest, "The audit backlog must drain.");
  assert.equal(backlogBatches, 3);
  await f.call(
    user,
    "/workspace",
    "PUT",
    { name: "Audit failure check" },
    owner,
  );
  const fail = async () => ({
    status: 503,
    headers: {},
    bytes: Buffer.alloc(0),
    cookies: [],
  });
  for (let attempt = 0; attempt < 5; attempt++) {
    await f.pool.query(
      "UPDATE lux_workspace_audit_streams SET next_attempt_at=now(),lease_until=NULL WHERE owner=$1",
      [owner],
    );
    await deliverAuditStreams(1, Date.now() + 10000, fail);
  }
  assert.equal(
    (await f.call(user, "/workspace/audit/stream", "GET", undefined, owner))
      .data.state,
    "paused",
  );
  // Retention removes expired history but keeps expired events a paused
  // stream has not delivered, up to a hard limit.
  const aged = async (days: number) =>
    (
      await f.pool.query(
        `INSERT INTO lux_workspace_audit(owner,actor,action,outcome,created_at)
         VALUES($1,'clerk:retention','PUT /workspace','succeeded',now()-make_interval(days=>$2::int)) RETURNING id::text`,
        [owner, days],
      )
    ).rows[0].id as string;
  const delivered400 = await aged(401);
  const pending400 = await aged(402);
  const pending800 = await aged(801);
  const recent = await aged(1);
  await f.pool.query(
    "UPDATE lux_workspace_audit_streams SET cursor=$2::bigint WHERE owner=$1",
    [owner, delivered400],
  );
  await pruneWorkspaceAudit(Date.now() + 10000);
  const kept = new Set(
    (
      await f.pool.query(
        "SELECT id::text FROM lux_workspace_audit WHERE id = ANY($1::bigint[])",
        [[delivered400, pending400, pending800, recent]],
      )
    ).rows.map((row) => row.id),
  );
  assert(!kept.has(delivered400), "Delivered expired events are removed.");
  assert(kept.has(pending400), "Undelivered events wait for the stream.");
  assert(!kept.has(pending800), "The hard limit bounds paused streams.");
  assert(kept.has(recent), "Recent events are kept.");
  console.log(
    "Transactional audit, secret exclusion, export, signed delivery, bounded retries, backlog draining, and retention passed.",
  );
} finally {
  await f.close();
}
