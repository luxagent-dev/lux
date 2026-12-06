// Failures: enterprise backlogs disappear from a healthy cron receipt; retries
// hide the original age; alerts expose secrets or omit recovery; unprivileged
// callers see global health; restored copies silently change row contents.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { PostgresStore } from "../src/postgres.ts";
import {
  operationalHealth,
  recordReconciliation,
} from "../src/operation-backlog.ts";
import { reportOperationalHeartbeat } from "../src/monitoring.ts";
import { seal } from "../src/secrets.ts";
import { createServer } from "node:http";
const f = await enterpriseFixture("operations");
const user = `user_operations_${randomUUID().replaceAll("-", "")}`;
const owner = (
  await f.call(user, "/workspaces", "POST", { name: "Operations" })
).data.owner;
const store = new PostgresStore(owner, f.pool);
const received: unknown[] = [];
const server = createServer(async (req, res) => {
  let body = "";
  for await (const part of req) body += part;
  received.push(body ? JSON.parse(body) : null);
  res.end("OK");
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
try {
  const denied = await f.call(user, "/operator/health");
  assert.equal(denied.status, 403);
  process.env.LUX_OPERATOR_USER_IDS = user;
  await recordReconciliation(store, "completed");
  assert.equal((await operationalHealth(store)).status, "healthy");
  await f.pool.query(
    "INSERT INTO lux_workspace_audit_streams(owner,url_box,secret_box,revision,paused_at,attempts) VALUES($1,$2,$3,$4,now(),5)",
    [
      owner,
      seal(
        "https://receiver.example.test/private?secret=hidden",
        `${owner}:audit:url`,
      ),
      seal("hidden", `${owner}:audit:secret`),
      randomUUID(),
    ],
  );
  const project = (
    await f.call(
      user,
      "/projects",
      "POST",
      { name: "Staging", origin: "https://staging.example.test" },
      owner,
    )
  ).data;
  const agent = (
    await f.call(
      user,
      "/agents",
      "POST",
      { projectId: project.id, name: "Smoke test", model: "gpt-6.2-sol" },
      owner,
    )
  ).data;
  await f.pool.query(
    "INSERT INTO lux_run_admissions(id,owner,agent_id,request,authority,agent_revision,reason,requested_at,next_attempt_at) VALUES($1,$2,$3,'{}','{}','original','{\"kind\":\"retry\"}',now()-interval '2 hours',now()+interval '5 minutes')",
    [randomUUID(), owner, agent.id],
  );
  await f.pool.query(
    "INSERT INTO lux_run_data_deletions(id,owner,run_id,requested_by,state,created_at,next_attempt_at) VALUES($1,$2,$3,$4,'blocked',now()-interval '1 hour',now()+interval '5 minutes')",
    [randomUUID(), owner, randomUUID(), `clerk:${user}`],
  );
  const connector = (
    await f.call(
      user,
      "/workspace/connectors",
      "POST",
      {
        name: "Offline customer host",
        image: `sha256:${"a".repeat(64)}`,
        origins: ["https://staging.example.test"],
      },
      owner,
    )
  ).data;
  await f.pool.query(
    "UPDATE lux_connectors SET created_at=now()-interval '1 hour' WHERE id=$1",
    [connector.id],
  );
  await f.pool.query(
    "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,expires_at,connector_id) VALUES($1,$2,'unusable','unusable',$3,now()+interval '1 hour',$4)",
    [randomUUID(), owner, randomUUID(), connector.id],
  );
  const health = (await f.call(user, "/operator/health")).data;
  assert.equal(health.status, "degraded");
  f.receipts.push({ stage: "enterprise-backlogs", health });
  for (const name of [
    "run_admission",
    "audit_stream",
    "data_erasure",
    "private_connector",
  ]) {
    const stage = health.backlogs.find((s: any) => s.stage === name);
    assert.equal(stage.overdue, 1);
    assert(stage.recovery.action);
    assert(stage.recovery.command);
    assert.equal(stage.samples[0].owner, owner);
  }
  assert(
    health.backlogs.find((s: any) => s.stage === "run_admission")
      .oldestAgeSeconds >= 7200,
  );
  assert(!JSON.stringify(health).includes("secret=hidden"));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  assert.equal(
    await reportOperationalHeartbeat(health, {
      success: origin,
      failure: origin,
    }),
    "sent",
  );
  const report = JSON.stringify(received[0]);
  assert(report.includes("run_admission"));
  assert(report.includes("recovery"));
  assert(!report.includes("hidden"));
  await f.pool.query("DELETE FROM lux_jobs WHERE owner=$1", [owner]);
  await f.pool.query("DELETE FROM lux_run_admissions WHERE owner=$1", [owner]);
  await f.pool.query("DELETE FROM lux_run_data_deletions WHERE owner=$1", [
    owner,
  ]);
  await f.pool.query("DELETE FROM lux_workspace_audit_streams WHERE owner=$1", [
    owner,
  ]);
  assert.equal((await operationalHealth(store)).status, "healthy");
  console.log(
    "Enterprise health, bounded alerts, original-age reporting, recovery instructions and authorization passed.",
  );
} finally {
  server.close();
  await f.close();
}
