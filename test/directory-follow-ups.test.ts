// Failures: three unavailable directories keep a fourth company's deployment,
// automatic check or fix waiting. A directory that never answers holds the batch.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, afterEach, before } from "node:test";
import { directoryCompany, directoryGrant } from "./directory-company.ts";
import { nativeIdentityFixture, clerkReply } from "./enterprise-identity.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { repairSettingsSchema } from "../src/repair-plan.ts";
import { verificationSettingsSchema } from "../src/verification-settings.ts";
import { seal } from "../src/secrets.ts";
import { asDispatcher } from "../src/dispatch-pacing.ts";

const user = "user_directory_batch";
process.env.CLERK_SECRET_KEY = "sk_test_offline_fixture";
const native = nativeIdentityFixture(user);
const directory = globalThis.fetch;
const requests: number[] = [];
const repository = "example/site";
let healthy = 3;
let stalled = false;
// Install the offline directory before loading Clerk, which retains fetch.
globalThis.fetch = async (input, init) => {
  const { hostname, pathname } = new URL(new Request(input, init).url);
  const membership = pathname.match(
    /\/organizations\/org_fixture(\d+)\/memberships/,
  );
  if (membership) {
    const index = Number(membership[1]);
    requests.push(index);
    if (stalled) return new Promise<Response>(() => {});
    if (index !== healthy)
      return clerkReply({ errors: [{ code: "unavailable" }] }, 503);
  }
  if (hostname === "api.openai.com" && pathname.startsWith("/v1/models/"))
    return Response.json({ id: pathname.split("/").at(-1), object: "model" });
  if (hostname === "api.github.com") {
    if (pathname === "/user/installations")
      return Response.json({
        installations: [
          {
            id: 42,
            permissions: { contents: "write", pull_requests: "write" },
          },
        ],
      });
    if (pathname === "/repos/example/site")
      return Response.json({
        id: 34,
        full_name: repository,
        default_branch: "main",
        private: false,
        permissions: { push: true },
      });
    if (pathname.endsWith("/git/ref/heads/main"))
      return Response.json({ object: { sha: "a".repeat(40) } });
  }
  return directory(input, init);
};
const { pageFixture } = await import("./page-fixture.ts");
const { PostgresStore } = await import("../src/postgres.ts");
const { dispatch, automationOwners } = await import("../src/dispatch.ts");
const { noHostedWorkers } = await import("../src/worker-host.ts");
const { retryDeployments } = await import("../src/github-deployments.ts");
const { missingServices } = await import("../src/hosted-runs.ts");
let f: Awaited<ReturnType<typeof pageFixture>>;
const companies: {
  store: InstanceType<typeof PostgresStore>;
  automationId: string;
}[] = [];
before(async () => {
  f = await pageFixture();
  for (let i = 0; i < 4; i++) {
    const owner = `workspace:${randomUUID()}`;
    const store = new PostgresStore(owner);
    const automationId = await directoryCompany(store, `clerk:${user}`, i);
    await store.query(
      "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,42,'example',1,$2)",
      [owner, seal("offline", `${owner}:42:github:access`)],
    );
    companies.push({ store, automationId });
  }
});
afterEach(async () => {
  delete process.env.CRON_SECRET;
  stalled = false;
  requests.length = 0;
  await f.pool.query(
    "DELETE FROM lux_deployment_events; DELETE FROM lux_deployment_rules; DELETE FROM lux_jobs; DELETE FROM lux_reservations; DELETE FROM lux_records",
  );
});
after(async () => {
  native.close();
  await f.close();
});

async function seed(
  index: number,
  stage: "deployment" | "verification" | "repair",
) {
  const { store, automationId } = companies[index]!;
  const enabledAt = new Date(Date.now() - 60000).toISOString();
  const project = await store.insert("project", {
    ...projectSchema.parse({ origin: `https://shop${index}.example.com` }),
    ...(stage === "verification" && {
      verificationSettings: verificationSettingsSchema.parse({ enabled: true }),
      verificationEnabledAt: enabledAt,
    }),
    ...(stage === "repair" && {
      repairSettings: repairSettingsSchema.parse({
        enabled: true,
        repository,
        installationId: 42,
      }),
      repairEnabledAt: enabledAt,
    }),
  });
  const agent = await store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      mode: "vanilla",
      execution: "openai_hosted",
      maxCostCents: 100,
    }),
  );
  await directoryGrant(store, `clerk:${user}`, agent.id, automationId);
  if (stage === "deployment") {
    const rule = randomUUID();
    await store.query(
      "INSERT INTO lux_deployment_rules(id,owner,installation_id,repository_id,repository_name,agent_id) VALUES($1,$2,42,34,$3,$4)",
      [rule, store.owner, repository, agent.id],
    );
    await store.query(
      `INSERT INTO lux_deployment_events(rule_id,deployment_id,status_id,result,next_attempt_at,retry_agent_id,retry_installation_id,retry_repository)
       VALUES($1,$2,$2,'pending',now()-$3*interval '1 minute',$4,42,$5)`,
      [rule, index + 1, 4 - index, agent.id, repository],
    );
    return;
  }
  const run = await store.insert("run", {
    agentId: agent.id,
    snapshot: { project, agent },
    execution: "openai_hosted",
    state: "completed",
    phase: "explore",
    actions: 0,
    verifierSessionIds: [],
    deadline: Date.now(),
    cleanPasses: 0,
    discoveryVersion: 1,
  });
  await store.insert("finding", {
    runId: run.id,
    projectId: project.id,
    title: "Checkout fails",
    impact: "Customers cannot pay.",
    suggestedFix: "Accept the card.",
    severity: "high",
    surface: project.origin,
    expected: "Loads",
    actual: "Error",
    steps: "Open",
    basis: "Public page",
    evidenceIds: [randomUUID()],
    status: "confirmed",
    fingerprint: randomUUID(),
  });
}

for (const stage of ["deployment", "verification", "repair"] as const) {
  test(`three failing directories leave the fourth company's ${stage} free to start`, async (t) => {
    for (const method of ["log", "info", "warn", "error"] as const)
      t.mock.method(console, method, () => {});
    for (const index of companies.keys()) await seed(index, stage);
    for (const name of missingServices()) process.env[name] = "local-test";
    if (stage === "deployment") {
      healthy = 3;
      await asDispatcher(() => retryDeployments(Date.now() + 5000));
      const { rows } = await f.pool.query(
        "SELECT result FROM lux_deployment_events ORDER BY deployment_id",
      );
      assert.deepEqual(
        rows.map((row) => row.result),
        ["pending", "pending", "pending", "queued"],
        String(requests),
      );
    } else {
      // Keep the selected order steady even across a minute boundary.
      const now = Date.now();
      t.mock.method(Date, "now", () => now);
      const owners = await automationOwners(stage);
      healthy = companies.findIndex(
        ({ store }) => store.owner === owners.at(-1),
      );
      await asDispatcher(() => dispatch(noHostedWorkers));
    }
    assert.deepEqual(
      new Set(requests.slice(0, 3)),
      new Set([0, 1, 2, 3].filter((i) => i !== healthy)),
    );
    assert.equal(requests[3], healthy);
    for (const [index, { store, automationId }] of companies.entries()) {
      const runs = (await store.list("run")).filter((run) =>
        stage === "verification" ? run.nativeCheck : run[stage],
      );
      assert.deepEqual(
        runs.map((run) => run.startedBy),
        index === healthy ? [`service:${automationId}`] : [],
      );
    }
  });
}

test("unanswered directories leave deployments pending at the batch deadline", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const index of companies.keys()) await seed(index, "deployment");
  for (const name of missingServices()) process.env[name] = "local-test";
  stalled = true;
  const started = performance.now();
  await asDispatcher(() => retryDeployments(Date.now() + 400));
  const elapsed = performance.now() - started;
  assert.deepEqual(new Set(requests), new Set([0, 1, 2]));
  assert.ok(elapsed < 1000, `waited ${elapsed} ms for a 400 ms budget`);
  const { rows } = await f.pool.query(
    "SELECT result, next_attempt_at > now() AS deferred FROM lux_deployment_events ORDER BY deployment_id",
  );
  assert.deepEqual(
    rows.map((row) => row.result),
    Array(4).fill("pending"),
  );
  assert.deepEqual(
    rows.map((row) => row.deferred),
    [true, true, true, false],
  );
});
