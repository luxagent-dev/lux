import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { organizeAgent } from "../src/agent-organization.ts";
import {
  runScheduleBatch,
  withAutomationDispatch,
} from "../src/automation-grants.ts";
import { checkFixesAfterDeploy, markFindingFixed } from "../src/fix-request.ts";
import {
  receiveGithubWebhook,
  retryDeployments,
} from "../src/github-deployments.ts";
import { enqueue } from "../src/hosted-runs.ts";
import { workspaceAutomationAccess } from "../src/service-accounts.ts";
import type { PostgresStore } from "../src/postgres.ts";
import { repairSettingsSchema } from "../src/repair-plan.ts";
import {
  enqueueAutomaticRepairs,
  enqueueRepairFeedback,
} from "../src/repair-dispatch.ts";
import { seal } from "../src/secrets.ts";
import { enqueueAutomaticVerification } from "../src/verification-dispatch.ts";
import type { nativeIdentityFixture } from "./enterprise-identity.ts";

// Continue the directory fixture's one real scheduled run through a check,
// a deployment, a draft fix and a requested revision with offline services.
export async function directoryAutomation(
  store: PostgresStore,
  directory: ReturnType<typeof nativeIdentityFixture>["state"],
) {
  const finish = async () => {
    const runs = await store.active();
    assert.equal(runs.length, 1);
    return store.update("run", runs[0]!.id, { state: "completed" });
  };
  const source = await finish();
  const repository = "example/site";
  const project = await store.update("project", source.snapshot.project.id, {
    repairSettings: repairSettingsSchema.parse({
      enabled: true,
      repository,
      installationId: 42,
    }),
    repairEnabledAt: source.createdAt,
  });
  const report = (index: number) =>
    store.insert("finding", {
      runId: source.id,
      projectId: project.id,
      status: "confirmed",
      severity: "medium",
      title: "Search returns no matches",
      expected: "Results appear",
      actual: "Nothing appears",
      basis: "A matching item exists",
      surface: "/",
      steps: "Search for a known item",
      impact: "Customers cannot find items",
      suggestedFix: "Include matches in results",
      evidenceIds: [randomUUID()],
      fingerprint: index.toString(16).padStart(64, "a"),
    });
  const finding = await report(0);
  const others = [];
  for (let i = 1; i < 20; i++) others.push((await report(i)).id);
  // A full batch of eligible findings must cost just one slow failure per
  // pass, even when the dispatcher calls the step on its own.
  const slowOutage = async (
    step: (store: PostgresStore) => Promise<number>,
  ) => {
    const findings = await store.list("finding");
    assert.equal(findings.length, 20);
    const before = directory.clerkRequests;
    directory.waitForMembership = () => delay(300);
    directory.membershipFailureAfter = 0;
    try {
      assert.equal(await step(store), 0);
      assert.equal(directory.clerkRequests - before, 1);
      assert.deepEqual(await store.list("finding"), findings);
    } finally {
      directory.waitForMembership = undefined;
      directory.membershipFailureAfter = undefined;
    }
  };
  const read = () => store.get("finding", finding.id);
  const events = await store.forRun("event", source.id);
  await slowOutage(enqueueAutomaticVerification);
  assert.equal(
    (await store.get("project", project.id)).verificationReservedCents,
    project.verificationReservedCents,
  );
  assert.deepEqual(await store.forRun("event", source.id), events);
  // The schedule ran out of time while Clerk was answering. Verification
  // must get a fresh check for that same company in the same dispatch.
  await withAutomationDispatch(async () => {
    const before = directory.clerkRequests;
    directory.waitForMembership = () => new Promise<void>(() => {});
    try {
      await runScheduleBatch(
        [{ owner: store.owner, id: source.agentId }],
        Date.now() + 250,
        async () => {
          await assert.rejects(
            workspaceAutomationAccess(store, source.snapshot.agent),
            { status: 503 },
          );
        },
      );
    } finally {
      directory.waitForMembership = undefined;
    }
    assert.equal(directory.clerkRequests - before, 1);
    assert.equal(await enqueueAutomaticVerification(store), 1);
    assert.equal(directory.clerkRequests - before, 3);
  });
  assert.equal((await finish()).nativeCheck?.findingId, finding.id);
  assert.ok((await read()).verificationAutoAttemptedAt);

  const commit = "b".repeat(40);
  const url = "https://github.com/example/site/pull/7";
  await store.query(
    "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,42,'example',1,$2)",
    [store.owner, seal("offline", `${store.owner}:42:github:access`)],
  );
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const { hostname, pathname } = new URL(new Request(input, init).url);
    if (hostname !== "api.github.com") return original(input, init);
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
    if (pathname.endsWith("/pulls/7"))
      return Response.json({
        number: 7,
        title: "Fix search",
        html_url: url,
        created_at: source.createdAt,
        state: "open",
        user: { login: "example" },
        head: { sha: commit, ref: `lux/fix-${finding.id}` },
        base: { ref: "main", repo: { full_name: repository } },
      });
    if (pathname.endsWith("/comments"))
      return Response.json([
        {
          id: 81,
          user: { login: "reviewer" },
          body: `Changes requested for commit ${commit}:\n\nHandle empty searches too.`,
        },
      ]);
    if (pathname.endsWith("/permission"))
      return Response.json({ permission: "write" });
    throw new Error("Unexpected GitHub request");
  };
  try {
    const rule = randomUUID();
    await store.query(
      `INSERT INTO lux_deployment_rules(id,owner,installation_id,repository_id,repository_name,agent_id)
       VALUES($1,$2,42,34,$3,$4)`,
      [rule, store.owner, repository, source.agentId],
    );
    const deploy = (id: number) =>
      receiveGithubWebhook(store, "deployment_status", {
        installation: { id: 42 },
        repository: { id: 34, full_name: repository },
        deployment: { id, environment: "Production" },
        deployment_status: { id: id + 100, state: "success" },
      });
    const result = async (id: number) =>
      (
        await store.query(
          "SELECT result,run_id,reason FROM lux_deployment_events WHERE rule_id=$1 AND deployment_id=$2",
          [rule, id],
        )
      ).rows[0];
    const retry = async () => {
      await store.query(
        "UPDATE lux_deployment_events SET next_attempt_at=now() WHERE rule_id=$1 AND result='pending'",
        [rule],
      );
      await retryDeployments(Date.now() + 5000);
    };
    directory.membershipFailureAfter = 0;
    await deploy(10);
    await retry();
    assert.deepEqual(await result(10), {
      result: "pending",
      run_id: null,
      reason: null,
    });
    directory.membershipFailureAfter = undefined;
    await deploy(10);
    assert.deepEqual(await store.active(), []);
    await retry();
    const deployed = await finish();
    assert.equal(deployed.deployment?.deploymentId, 10);
    assert.equal(deployed.startedBy, source.startedBy);
    assert.equal((await result(10)).run_id, deployed.id);
    await deploy(10);
    assert.deepEqual(await store.active(), []);

    // A confirmed loss of authority on retry is final.
    directory.membershipFailureAfter = 0;
    await deploy(11);
    assert.equal((await result(11)).result, "pending");
    directory.membershipFailureAfter = undefined;
    directory.membershipRole = "org:member";
    await retry();
    assert.equal((await result(11)).result, "skipped");
    directory.membershipRole = "org:admin";
    await retry();
    await deploy(11);
    assert.deepEqual(await store.active(), []);

    await organizeAgent(store, source.agentId, { action: "archive" });
    await assert.rejects(enqueue(store, source.agentId), /Restore this agent/);
    await slowOutage(enqueueAutomaticRepairs);
    assert.deepEqual(await store.forRun("event", source.id), events);
    // Repairs take the newest finding first. Keep only the original for
    // the recovery and requested revision below.
    await store.query(
      "DELETE FROM lux_records WHERE owner=$1 AND kind='finding' AND id=ANY($2::uuid[])",
      [store.owner, others],
    );
    assert.equal(await enqueueAutomaticRepairs(store), 1);
    const repair = await finish();
    assert.equal(repair.repair?.revision, 1);
    assert.equal(repair.startedBy, source.startedBy);
    assert.ok((await read()).repairAutoAttemptedAt);
    await store.update("run", repair.id, {
      repairResult: { commit, number: 7, url, state: "draft" },
    });
    const before = await store.forRun("event", repair.id);
    directory.membershipFailureAfter = 0;
    await enqueueRepairFeedback(store);
    const waiting = await store.get("run", repair.id);
    assert.ok(waiting.repairFeedbackCheckedAt);
    assert.equal(waiting.repairFeedbackAttemptedId, undefined);
    assert.deepEqual(await store.forRun("event", repair.id), before);
    directory.membershipFailureAfter = undefined;
    await store.update("run", repair.id, { repairFeedbackCheckedAt: 0 });
    await enqueueRepairFeedback(store);
    assert.equal((await finish()).repair?.revision, 2);
    assert.equal(
      (await store.get("run", repair.id)).repairFeedbackAttemptedId,
      81,
    );

    // A finding from an archived agent can also use the current default
    // account. Following up must not restore the agent or its schedule.
    await store.update("agent", source.agentId, { automationId: undefined });
    await markFindingFixed(store, finding.id, "fixture");
    assert.deepEqual(await checkFixesAfterDeploy(store, project.id, "12"), [
      finding.id,
    ]);
    const checked = await finish();
    assert.equal(checked.nativeCheck?.findingId, finding.id);
    assert.equal(
      checked.startedBy,
      (await workspaceAutomationAccess(store))?.actor,
    );
    const archived = await store.get("agent", source.agentId);
    assert.ok(archived.archivedAt);
    assert.equal(archived.nextRunAt, undefined);
  } finally {
    globalThis.fetch = original;
    directory.membershipFailureAfter = undefined;
  }
}
