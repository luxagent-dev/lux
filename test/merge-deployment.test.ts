// Failures: the deployment run consumes the check, stale deliveries authorize it,
// a refused request keeps later fixes from reaching the queue, or one customer's
// failed deployment stops the checks of the others.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { pageFixture, person } from "./page-fixture.ts";
import { markFindingFixed } from "../src/fix-request.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import {
  receiveGithubWebhook,
  retryDeployments,
  productionCheckDueSql,
} from "../src/github-deployments.ts";
import { dispatch } from "../src/dispatch.ts";
import { noHostedWorkers } from "../src/worker-host.ts";
import { missingServices } from "../src/hosted-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { PREFERRED_MODELS, type ProviderId } from "../src/models.ts";
import { writeProviderKey } from "../src/provider-key-storage.ts";
import { seal } from "../src/secrets.ts";

test("production fix checks through GitHub and the dispatcher", async (t) => {
  const before = { ...process.env };
  delete process.env.LUX_RUNTIME_DATABASE_URL;
  const f = await pageFixture();
  t.after(async () => {
    await f.close();
    for (const name of Object.keys(process.env))
      if (!(name in before)) delete process.env[name];
    Object.assign(process.env, before);
  });
  for (const name of missingServices()) process.env[name] = "local-test";

  const repository = "acme/shop";
  const sha = "a".repeat(40),
    merge = "d".repeat(40);
  t.mock.method(S3Client.prototype, "send", async () => ({ Contents: [] }));
  let providerFailure: string | undefined;
  let failAccess = false;
  let refusals = 0;
  let duringComparison: (() => Promise<void>) | undefined;
  let revisionReads = 0,
    comparisons = 0,
    reads = 0,
    unavailable = false;
  const rename = "acme/new-shop";
  const behind = "b".repeat(40),
    ahead = "c".repeat(40);
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      assert.equal(req.method, "GET");
      if (
        url.hostname === "api.openai.com" &&
        url.pathname.startsWith("/v1/models/")
      ) {
        if (providerFailure)
          return Response.json(
            { error: { code: providerFailure, message: "provider limit" } },
            { status: 429, headers: { "x-should-retry": "false" } },
          );
        return Response.json({
          id: url.pathname.split("/").at(-1),
          object: "model",
        });
      }
      if (
        url.hostname === "generativelanguage.googleapis.com" ||
        url.hostname === "api.anthropic.com"
      ) {
        const google = url.hostname === "generativelanguage.googleapis.com";
        const model = url.pathname.includes("/models/");
        if (!model)
          assert.match(
            url.pathname,
            google ? /\/environments$/ : /\/sessions$/,
          );
        if (providerFailure && model !== failAccess) {
          refusals++;
          if (google && providerFailure.startsWith("header_")) {
            const details: object[] = [
              {
                "@type": "type.googleapis.com/google.rpc.RequestInfo",
                requestId: "synthetic",
              },
            ];
            if (providerFailure === "header_quota")
              details.push({
                "@type": "type.googleapis.com/google.rpc.QuotaFailure",
                violations: [{ quotaValue: "0" }],
              });
            if (providerFailure === "header_billing")
              details.push({
                "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                reason: "BILLING_DISABLED",
              });
            if (providerFailure === "header_unknown")
              details.push({
                "@type": "type.googleapis.com/google.rpc.Unknown",
              });
            return Response.json(
              { error: { status: "RESOURCE_EXHAUSTED", details } },
              {
                status: 429,
                headers: {
                  "retry-after":
                    providerFailure === "header_invalid" ? "later" : "30",
                },
              },
            );
          }
          if (!google && providerFailure.startsWith("detail_"))
            return Response.json(
              {
                error: {
                  type: "rate_limit_error",
                  details: {
                    error_code: providerFailure.slice("detail_".length),
                  },
                },
              },
              { status: 429, headers: { "retry-after": "30" } },
            );
          const denied = providerFailure === "permission_denied";
          const limited = providerFailure === "rate_limit_exceeded";
          const error = google
            ? {
                status: denied ? "PERMISSION_DENIED" : "RESOURCE_EXHAUSTED",
                details: failAccess
                  ? [
                      {
                        "@type": "type.googleapis.com/google.rpc.RetryInfo",
                        retryDelay: "30s",
                      },
                    ]
                  : providerFailure === "ambiguous"
                    ? []
                    : [
                        {
                          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                          reason: providerFailure.toUpperCase(),
                        },
                      ],
              }
            : {
                ...(providerFailure === "ambiguous"
                  ? { details: { error_code: "insufficient_quota" } }
                  : {}),
                type:
                  limited || providerFailure === "ambiguous"
                    ? "rate_limit_error"
                    : denied
                      ? "permission_error"
                      : "billing_error",
              };
          return Response.json({ error }, { status: denied ? 403 : 429 });
        }
        return Response.json(
          model
            ? { id: url.pathname.split("/").at(-1) }
            : { data: [], next_page: null },
        );
      }
      assert.equal(url.hostname, "api.github.com");
      if (url.pathname === "/repos/acme/shop/deployments/95") {
        revisionReads++;
        return Response.json({ sha: merge, created_at: time(1) });
      }
      if (url.pathname.includes("/compare/")) {
        comparisons++;
        await duringComparison?.();
        assert.match(
          url.pathname,
          /^\/repos\/acme\/(new-)?shop\/compare\/[a-f0-9]{40}\.\.\.[a-f0-9]{40}$/,
        );
        return Response.json({
          status: url.pathname.endsWith(ahead) ? "ahead" : "behind",
        });
      }
      reads++;
      if (unavailable) return new Response("{}", { status: 503 });
      assert.ok([repository, rename].includes(url.pathname.slice(7)));
      return Response.json({ id: 34, full_name: url.pathname.slice(7) });
    },
  );
  const time = (seconds = 0, ms = 0) =>
    new Date(Date.UTC(2026, 1, 1, 0, 0, seconds, ms)).toISOString();
  const retry = () => retryDeployments(Date.now() + 10000);
  const due = async () => (await f.pool.query(productionCheckDueSql)).rowCount;
  let installation = 10;
  t.afterEach(async () => {
    // These subtests complete synthetic runs without worker settlement.
    // Keep the real monthly cap, but don't carry reservations into another case.
    await f.pool.query("DELETE FROM lux_usage WHERE owner='__platform__'");
    await f.pool.query("UPDATE lux_deployment_rules SET enabled=false");
    await f.pool.query(
      "UPDATE lux_records SET data=data || '{\"state\":\"completed\"}'::jsonb WHERE kind='run' AND data->>'state'='queued'",
    );
  });
  const setup = async (
    company = false,
    sourceState = "completed",
    provider: ProviderId = "openai",
  ) => {
    const owner = company ? f.workspace : person();
    const store = new PostgresStore(owner, f.pool);
    const install = ++installation;
    const project = await store.insert(
      "project",
      projectSchema.parse({ name: "Shop", origin: "https://shop.example.com" }),
    );
    const agent = await store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        mode: "vanilla",
        model: PREFERRED_MODELS.find(([name]) => name === provider)?.[1],
        execution: "openai_hosted",
        task: "Check the shop.",
        maxCostCents: 500,
      }),
    );
    if (provider !== "openai")
      await writeProviderKey(store, provider, "default", "synthetic-key");
    await store.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [owner, seal("sk-test-key", owner + ":openai")],
    );
    await store.query(
      "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,$3,'acme',99,$2)",
      [
        owner,
        seal("user-token", owner + ":" + install + ":github:access"),
        install,
      ],
    );
    const rule = randomUUID();
    await store.query(
      "INSERT INTO lux_deployment_rules(id,owner,installation_id,repository_id,repository_name,agent_id,enabled,max_runs_per_day) VALUES($1,$2,$5,34,$3,$4,true,20)",
      [rule, owner, repository, agent.id, install],
    );
    const source = await f.save(
      "run",
      {
        projectId: project.id,
        agentId: agent.id,
        execution: "openai_hosted",
        state: sourceState,
        snapshot: { project, agent },
      },
      owner,
    );
    const publish = async (
      number: number,
      commit: string | null = merge,
      role?: string,
    ) => {
      let runId = source;
      if (role) {
        const other = await store.insert(
          "agent",
          agentSchema.parse({ ...agent, role }),
        );
        runId = await f.save(
          "run",
          {
            projectId: project.id,
            agentId: other.id,
            execution: "openai_hosted",
            state: "completed",
            snapshot: { project, agent: other },
          },
          owner,
        );
      }
      const issue = await f.save(
        "finding",
        {
          projectId: project.id,
          runId,
          status: "confirmed",
          title: "Cart price",
          expected: "$42",
          actual: "$43",
          surface: project.origin,
          steps: ["Open cart"],
        },
        owner,
      );
      const publication = await f.save(
        "run",
        {
          state: "completed",
          repair: { findingId: issue, repository, revision: 1 },
          repairResult: { number, commit: sha },
        },
        owner,
      );
      await store.recordPublication(
        await store.get("run", publication),
        number * 100,
      );
      const checks = async () =>
        (await store.list("run")).filter(
          (r) =>
            r.nativeCheck?.findingId === issue ||
            r.fixCheck?.findingId === issue,
        );
      const merged = (
        merged_at: string,
        name = repository,
        id: number | null = 34,
      ) =>
        receiveGithubWebhook(
          new PostgresStore("__github__", f.pool),
          "pull_request",
          {
            action: "closed",
            installation: { id: install },
            repository: {
              id: id ?? undefined,
              full_name: name,
              default_branch: "main",
            },
            pull_request: {
              id: number * 100,
              number,
              merged: true,
              merged_at,
              merge_commit_sha: commit,
              head: { sha },
              base: { ref: "main", repo: { full_name: name } },
            },
          },
        );
      const request = async () =>
        (await store.get("finding", issue)).fixRequest;
      return { issue, checks, merged, request };
    };
    const deploy = (
      id: number,
      created_at: string | undefined,
      revision = merge,
      state = "success",
      repo = 34,
      name = repository,
      status = { id, created_at },
    ) =>
      receiveGithubWebhook(
        new PostgresStore("__github__", f.pool),
        "deployment_status",
        {
          installation: { id: install },
          repository: { id: repo, full_name: name },
          deployment: {
            id,
            environment: "Production",
            sha: created_at ? revision : undefined,
            created_at,
          },
          deployment_status: { ...status, state },
        },
      );
    const finish = async (id: number) => {
      const active = (await store.list("run")).find(
        (r) => r.deployment?.deploymentId === id,
      );
      assert.equal(active?.state, "queued");
      await store.update("run", active.id, { state: "completed" });
    };
    const separateAgent = async (role = "observer") => {
      const other = await store.insert(
        "agent",
        agentSchema.parse({ ...agent, role }),
      );
      await store.query(
        "UPDATE lux_deployment_rules SET agent_id=$2 WHERE id=$1",
        [rule, other.id],
      );
    };
    const event = async (id: number) =>
      (
        await store.query(
          "SELECT * FROM lux_deployment_events WHERE rule_id=$1 AND deployment_id=$2",
          [rule, id],
        )
      ).rows[0];
    return {
      store,
      owner,
      source,
      rule,
      publish,
      deploy,
      finish,
      separateAgent,
      event,
    };
  };
  await t.test(
    "a production run cannot consume the merged fix's only check",
    async () => {
      const { store, publish, deploy, event, rule, owner } = await setup();
      const first = await publish(7);
      const detail = async () => {
        const response = await f.open("/findings/" + first.issue + "/queue", {
          actor: owner,
          owner,
        });
        assert.equal(response.status, 200);
        return response.json();
      };
      const now = new Date().toISOString();
      await first.merged(now);
      assert.equal((await detail()).fixWait, "deployment");
      assert.equal((await first.checks()).length, 0);
      const later = new Date(Date.now() + 1000).toISOString();
      await deploy(1, later);
      await deploy(1, later);
      const active = (await store.list("run")).find(
        (r) => r.deployment?.deploymentId === 1,
      );
      assert.equal(active?.state, "queued");
      assert.equal((await first.checks()).length, 0);
      assert.equal((await detail()).fixWait, "busy");
      await store.query(
        "UPDATE lux_deployment_rules SET repository_id=35 WHERE id=$1",
        [rule],
      );
      assert.equal((await detail()).fixWait, undefined);
      await store.query(
        "UPDATE lux_deployment_rules SET repository_id=34 WHERE id=$1",
        [rule],
      );
      await store.query(
        "UPDATE lux_deployment_fix_attempts SET requested_at='stale' WHERE rule_id=$1",
        [rule],
      );
      assert.equal((await detail()).fixWait, undefined);
      await store.query(
        "UPDATE lux_deployment_fix_attempts SET requested_at=$2 WHERE rule_id=$1",
        [rule, (await first.request())!.requestedAt],
      );
      assert.equal((await detail()).fixWait, "busy");
      const beforeReads = reads;
      await retry();
      assert.equal(reads, beforeReads);
      assert.equal(await due(), 0);
      assert.equal((await event(1)).fix_checks, 0);
      await store.update("run", active.id, { state: "completed" });
      assert.equal(await due(), 1);
      assert.equal((await detail()).fixWait, undefined);
      await dispatch(noHostedWorkers);
      assert.equal((await detail()).fixStatus.state, "checking");
      assert.equal((await detail()).fixWait, undefined);
      assert.equal(
        (await first.checks()).length,
        1,
        "dispatcher queues one check once the agent is free",
      );
      await retryDeployments(Date.now() + 10000);
      assert.equal((await first.checks()).length, 1);
    },
  );
  await t.test(
    "a manually marked fix still checks on a deployment without revision metadata",
    async () => {
      const { store, owner, publish, deploy, separateAgent, event } =
        await setup();
      await separateAgent();
      const watched = [];
      for (let i = 0; i < 5; i++) {
        const fix = await publish(50 + i);
        await fix.merged(time());
        watched.push(fix);
      }
      const manual = await publish(8);
      await markFindingFixed(store, manual.issue, owner);
      await deploy(2, undefined);
      assert.equal((await event(2)).result, "queued");
      for (const fix of watched) assert.equal((await fix.checks()).length, 0);
      assert.equal((await manual.checks()).length, 1);
      assert.equal((await manual.request())?.deploymentId, "2");
      assert.equal((await event(2)).fix_checks, 1);
    },
  );
  await t.test(
    "excluded merges cannot use up the only opportunity for a manually marked fix",
    async () => {
      const { store, owner, publish, deploy, separateAgent, event } =
        await setup();
      await separateAgent();
      for (let i = 0; i < 5; i++) {
        const fix = await publish(60 + i, String(i + 1).repeat(40));
        await fix.merged(time());
      }
      const manual = await publish(65);
      await markFindingFixed(store, manual.issue, owner);
      await deploy(19, time(1));
      await retry();
      assert.equal((await manual.checks()).length, 1);
      assert.equal((await event(19)).fix_checks, 1);
      assert.equal(await due(), 0);
    },
  );
  await t.test(
    "a rollback is compared only once and cannot hide a later included merge",
    async () => {
      const { publish, deploy, finish } = await setup();
      const excluded = [];
      for (let i = 0; i < 5; i++) {
        const fix = await publish(10 + i, String(i + 1).repeat(40));
        await fix.merged(time());
        excluded.push(fix);
      }
      const last = await publish(15);
      await last.merged(time());
      const before = comparisons;
      await deploy(3, time(1));
      await finish(3);
      await dispatch(noHostedWorkers);
      await retry();
      assert.equal(comparisons - before, 5);
      assert.equal((await last.checks()).length, 1);
      for (const fix of excluded) assert.equal((await fix.checks()).length, 0);
    },
  );
  await t.test(
    "closed, duplicate, missing commit and manually checking findings leave dispatch idle",
    async () => {
      const { store, publish, deploy, finish, owner } = await setup();
      await deploy(4, time(1));
      await finish(4);
      const closed = await publish(16),
        duplicate = await publish(17),
        missing = await publish(18, null),
        manual = await publish(19);
      for (const fix of [closed, duplicate, missing, manual])
        await fix.merged(time());
      await store.update("finding", closed.issue, { queueState: "fixed" });
      await store.update("finding", duplicate.issue, {
        duplicateOf: closed.issue,
      });
      const response = await f.open(
        "/findings/" + manual.issue + "/fix-request/check",
        { actor: owner, owner, method: "POST", body: {} },
      );
      assert.equal(response.status, 200);
      const before = reads;
      await retry();
      assert.equal(reads, before);
      assert.equal((await manual.checks()).length, 1);
      assert.equal(await due(), 0);
    },
  );
  for (const cause of ["scope", "workspace"]) {
    await t.test(
      cause + " contention releases one check on dispatch",
      async () => {
        const { store, owner, publish, deploy, finish, separateAgent, event } =
          await setup();
        await separateAgent(cause === "scope" ? "Customer" : "observer");
        if (cause === "workspace")
          await store.query(
            "INSERT INTO lux_limits(owner,concurrent_runs) VALUES($1,1)",
            [owner],
          );
        const fix = await publish(20);
        await fix.merged(time());
        await deploy(5, time(1));
        assert.equal((await event(5)).fix_checks, 0);
        assert.equal((await fix.checks()).length, 0);
        await finish(5);
        await dispatch(noHostedWorkers);
        assert.equal((await fix.checks()).length, 1);
        assert.equal((await event(5)).fix_checks, 1);
      },
    );
  }
  await t.test(
    "a late same-second merge after a rename uses the GitHub repository id",
    async () => {
      const { publish, deploy, finish, event } = await setup();
      const fix = await publish(21);
      await deploy(6, time(), ahead, "success", 34, rename);
      await finish(6);
      await Promise.all([
        fix.merged(time(0, 984), rename),
        fix.merged(time(0, 984), rename),
      ]);
      assert.equal((await fix.request())?.mergedRepositoryId, 34);
      assert.equal((await fix.checks()).length, 0);
      assert.equal(await due(), 1);
      await Promise.all([retry(), retry()]);
      assert.equal((await fix.checks()).length, 1);
      assert.equal((await event(6)).fix_checks, 1);
      await fix.merged(time(), rename);
      await deploy(6, time(), ahead, "success", 34, rename);
      await retry();
      assert.equal((await fix.checks()).length, 1);
    },
  );
  await t.test(
    "a different repository id with the same name does not defer a merge",
    async () => {
      const { publish } = await setup();
      const fix = await publish(22);
      await fix.merged(time(), repository, 99);
      assert.equal((await fix.checks()).length, 1);
      assert.equal((await fix.request())?.mergedRepository, undefined);
    },
  );
  await t.test(
    "a newer rollback supersedes a delayed success and only a matching deployment can check",
    async () => {
      const { publish, deploy, finish, event } = await setup();
      const fix = await publish(23);
      await fix.merged(time(2));
      await deploy(7, time(1));
      await finish(7);
      await deploy(8, time(3), merge, "failure");
      await deploy(9, time(3), merge, "success", 99);
      assert.equal(await event(8), undefined);
      assert.equal(await event(9), undefined);
      await retry();
      assert.equal((await fix.checks()).length, 0);
      await deploy(11, time(5), behind);
      await finish(11);
      await deploy(10, time(4));
      await finish(10);
      await dispatch(noHostedWorkers);
      assert.equal((await fix.checks()).length, 0);
      assert.equal(await due(), 0);
      await deploy(12, time(6));
      await finish(12);
      await dispatch(noHostedWorkers);
      assert.equal((await fix.checks()).length, 1);
      assert.equal((await fix.request())?.deploymentId, "12");
    },
  );
  await t.test(
    "a newer success with no timestamps blocks older revision proof",
    async () => {
      const { publish, deploy, finish, event } = await setup();
      const fix = await publish(70);
      await fix.merged(time());
      await deploy(80, time(1), merge, "success", 34, repository, {
        id: 101,
        created_at: time(4),
      });
      await finish(80);
      await deploy(71, undefined, behind, "success", 34, repository, {
        id: 102,
        created_at: undefined,
      });
      await finish(71);
      await dispatch(noHostedWorkers);
      assert.equal((await fix.checks()).length, 0);
      assert.equal((await event(80)).fix_checks, 0);
      assert.equal(await due(), 0);
      await deploy(72, time(2), merge, "success", 34, repository, {
        id: 103,
        created_at: time(5),
      });
      await finish(72);
      await retry();
      assert.equal((await fix.request())?.deploymentId, "72");
    },
  );
  await t.test(
    "a fresh status on a reused deployment rolls back without another run",
    async () => {
      const { store, publish, deploy, finish, event } = await setup();
      const rollback = (id: number, seconds: number) =>
        deploy(91, time(1), behind, "success", 34, repository, {
          id,
          created_at: time(seconds),
        });
      const included = (id: number, seconds: number) =>
        deploy(90, time(2), merge, "success", 34, repository, {
          id,
          created_at: time(seconds),
        });
      await rollback(201, 3);
      await finish(91);
      await included(202, 4);
      await finish(90);
      await rollback(203, 4);
      await included(202, 4);
      const fix = await publish(71);
      await fix.merged(time());
      await dispatch(noHostedWorkers);
      assert.equal((await fix.checks()).length, 0);
      assert.equal(Number((await event(91)).status_id), 203);
      await included(204, 6);
      await rollback(201, 3);
      await rollback(205, 5);
      await dispatch(noHostedWorkers);
      assert.equal((await fix.request())?.deploymentId, "90");
      await included(206, 7);
      await retry();
      assert.equal((await fix.checks()).length, 1);
      assert.equal((await event(90)).fix_checks, 1);
      assert.equal(
        (await store.list("run")).filter((run) => run.deployment).length,
        2,
      );
    },
  );
  // The schema can be newer than the writer between migration and promotion.
  for (const writer of ["legacy", "revision"]) {
    for (const timing of [
      "late merge",
      "in-flight comparison",
      "reused deployment",
    ]) {
      await t.test(
        writer + " rollback before promotion blocks " + timing,
        async () => {
          const { store, rule, publish, deploy, finish, event } = await setup();
          if (timing === "reused deployment") {
            await deploy(121, time(1), behind);
            await finish(121);
          }
          await deploy(122, time(2), ahead);
          await finish(122);
          const rollback = async () => {
            duringComparison = undefined;
            await store.transaction(async () => {
              if (writer === "legacy") {
                await store.query(
                  `INSERT INTO lux_deployment_events(rule_id,deployment_id,status_id,result)
                 VALUES($1,121,123,'skipped') ON CONFLICT DO NOTHING RETURNING rule_id`,
                  [rule],
                );
                return;
              }
              const inserted = await store.query(
                `INSERT INTO lux_deployment_events(rule_id,deployment_id,status_id,result,
                 production_sha,production_created_at,production_success_at,production_project_id,
                 production_repository_id,production_installation_id)
               SELECT rule_id,121,123,'skipped',$2,$3,$4,production_project_id,
                 production_repository_id,production_installation_id
               FROM lux_deployment_events WHERE rule_id=$1 AND deployment_id=122
               ON CONFLICT DO NOTHING RETURNING rule_id`,
                [rule, behind, time(1), time(3)],
              );
              if (!inserted.rowCount)
                await store.query(
                  `UPDATE lux_deployment_events SET status_id=123,production_success_at=$2
                 WHERE rule_id=$1 AND deployment_id=121`,
                  [rule, time(3)],
                );
            });
          };
          if (timing === "in-flight comparison") duringComparison = rollback;
          else await rollback();
          const fix = await publish(120);
          await fix.merged(time());
          await dispatch(noHostedWorkers);
          assert.equal(duringComparison, undefined);
          assert.equal((await fix.checks()).length, 0);
          assert.equal((await event(122)).fix_checks, 0);
          assert.equal((await event(121)).fix_checks, 0);
          // A rollback arriving during comparison gets its own comparison
          // on the following dispatch if the old writer supplied a revision.
          assert.equal(
            await due(),
            writer === "revision" && timing === "in-flight comparison" ? 1 : 0,
          );
          await retry();
          assert.equal((await fix.checks()).length, 0);
          assert.equal(await due(), 0);
          await deploy(124, time(4));
          await finish(124);
          await retry();
          assert.equal((await fix.request())?.deploymentId, "124");
          assert.equal((await fix.checks()).length, 1);
        },
      );
    }
  }
  for (const legacyFirst of [false, true]) {
    await t.test(
      "a clockless replay cannot override a known timestamp, legacy first " +
        legacyFirst,
      async () => {
        const { store, rule, publish, deploy, finish, event } = await setup();
        await deploy(125, time(1), merge, "success", 34, repository, {
          id: legacyFirst ? 308 : 310,
          created_at: time(5),
        });
        await finish(125);
        await deploy(126, time(2), behind, "success", 34, repository, {
          id: 309,
          created_at: time(8),
        });
        await finish(126);
        await store.query(
          `INSERT INTO lux_deployment_events(rule_id,deployment_id,status_id,result)
       VALUES($1,125,310,'skipped') ON CONFLICT DO NOTHING RETURNING rule_id`,
          [rule],
        );
        if (legacyFirst)
          await deploy(125, time(1), merge, "success", 34, repository, {
            id: 310,
            created_at: time(5),
          });
        const fix = await publish(121);
        await fix.merged(time());
        await retry();
        assert.equal((await fix.checks()).length, 0);
        assert.equal((await event(125)).fix_checks, 0);
        assert.equal(await due(), 0);
      },
    );
  }
  function permutations(ids: number[]): number[][] {
    return ids.length
      ? ids.flatMap((id) =>
          permutations(ids.filter((other) => other !== id)).map((rest) => [
            id,
            ...rest,
          ]),
        )
      : [[]];
  }
  for (const order of permutations([203, 204, 205, 206])) {
    await t.test("mixed rollback statuses " + order.join(", "), async () => {
      const { store, publish, deploy, finish, event } = await setup();
      const seen = new Set<number>();
      for (const id of order) {
        const deployment = id === 203 ? 110 : 111;
        await deploy(
          deployment,
          time(deployment === 110 ? 2 : 1),
          deployment === 110 ? merge : behind,
          "success",
          34,
          repository,
          {
            id,
            created_at:
              id === 205
                ? undefined
                : time(id === 203 ? 6 : id === 204 ? 8 : 5),
          },
        );
        if (!seen.has(deployment)) await finish(deployment);
        seen.add(deployment);
      }
      const fix = await publish(100);
      await fix.merged(time());
      await retry();
      assert.equal((await fix.checks()).length, 0);
      // A higher ID with an older clock still cannot replace the rollback.
      const included = (id: number, seconds: number) =>
        deploy(110, time(2), merge, "success", 34, repository, {
          id,
          created_at: time(seconds),
        });
      await included(207, 7);
      await retry();
      assert.equal((await fix.checks()).length, 0);
      await included(208, 8);
      await retry();
      await included(208, 8);
      await retry();
      assert.equal((await fix.checks()).length, 1);
      assert.equal((await event(110)).fix_checks, 1);
      assert.equal((await event(111)).fix_checks, 0);
      assert.equal(
        (await store.list("run")).filter((r) => r.deployment).length,
        2,
      );
    });
  }
  await t.test(
    "a clockless success cannot win a cycle across deployments",
    async () => {
      const { publish, deploy, finish } = await setup();
      for (const [id, created_at] of [
        [204, time(8)],
        [205, undefined],
        [206, time(5)],
      ] as const) {
        await deploy(
          id,
          time(1),
          id === 205 ? merge : behind,
          "success",
          34,
          repository,
          { id, created_at },
        );
        await finish(id);
      }
      const fix = await publish(101);
      await fix.merged(time());
      await retry();
      assert.equal((await fix.checks()).length, 0);
      await deploy(205, time(1), merge, "success", 34, repository, {
        id: 207,
        created_at: undefined,
      });
      await retry();
      assert.equal((await fix.checks()).length, 1);
    },
  );
  const pending310 = async (store: PostgresStore, rule: string) => {
    await store.query(
      `INSERT INTO lux_deployment_events(rule_id,deployment_id,status_id,result,
        next_attempt_at,retry_agent_id,retry_installation_id,retry_repository)
       SELECT id,95,310,'pending',now(),agent_id,installation_id,repository_name
       FROM lux_deployment_rules WHERE id=$1`,
      [rule],
    );
  };
  for (const order of ["rollback first", "clock first", "revision first"]) {
    await t.test("a pending status gains its clock, " + order, async () => {
      const { store, rule, publish, deploy, finish, event } = await setup();
      await pending310(store, rule);
      const fix = await publish(122);
      const enrich = () =>
        deploy(95, time(1), merge, "success", 34, repository, {
          id: 310,
          created_at: time(5),
        });
      if (order === "clock first") await enrich();
      await deploy(96, time(2), behind, "success", 34, repository, {
        id: 309,
        created_at: time(8),
      });
      await finish(96);
      if (order === "rollback first") await enrich();
      await fix.merged(time());
      const before = revisionReads;
      await dispatch(noHostedWorkers);
      const recovered = await event(95);
      assert.equal(recovered.result, "queued");
      assert.equal(recovered.production_repository_id, "34");
      if (order === "revision first") {
        assert.equal(revisionReads - before, 1);
        assert.equal(recovered.production_sha, merge);
        await enrich();
      }
      await finish(95);
      await dispatch(noHostedWorkers);
      await retry();
      assert.equal((await fix.checks()).length, 0);
      assert.equal((await event(95)).fix_checks, 0);
      assert.equal(
        (await event(95)).production_success_at.toISOString(),
        time(5),
      );
      assert.equal(await due(), 0);
      await deploy(95, time(1), merge, "success", 34, repository, {
        id: 311,
        created_at: time(9),
      });
      await enrich();
      await retry();
      await retry();
      assert.equal((await fix.request())?.deploymentId, "95");
      assert.equal((await fix.checks()).length, 1);
      assert.equal((await event(95)).fix_checks, 1);
      assert.equal(
        (await store.list("run")).filter((run) => run.deployment).length,
        2,
      );
    });
  }
  await t.test(
    "a clock arriving during comparison invalidates the pending claim",
    async () => {
      const { publish, deploy, finish, event } = await setup();
      const included = (created_at?: string) =>
        deploy(99, time(1), ahead, "success", 34, repository, {
          id: 310,
          created_at,
        });
      await included();
      await finish(99);
      await deploy(100, time(2), behind, "success", 34, repository, {
        id: 309,
        created_at: time(8),
      });
      await finish(100);
      const fix = await publish(124);
      await fix.merged(time());
      duringComparison = async () => {
        duringComparison = undefined;
        await included(time(5));
      };
      await retry();
      assert.equal(duringComparison, undefined);
      await included();
      await retry();
      assert.equal((await fix.checks()).length, 0);
      assert.equal((await event(99)).fix_checks, 0);
      assert.equal(await due(), 0);
    },
  );
  await t.test(
    "enriching a status preserves other unresolved successes",
    async () => {
      const { store, rule, publish, deploy, finish, event } = await setup();
      await deploy(97, time(1), merge, "success", 34, repository, {
        id: 307,
        created_at: time(8),
      });
      await finish(97);
      const rollback = (id: number, seconds?: number) =>
        deploy(98, time(2), behind, "success", 34, repository, {
          id,
          created_at: seconds === undefined ? undefined : time(seconds),
        });
      await rollback(310);
      await finish(98);
      // The lower untimed status conflicts on the deployment and is absent
      // from its event row. It still prevents 307 from beating every ID.
      await rollback(308);
      await rollback(310, 5);
      const fix = await publish(123);
      await fix.merged(time());
      await retry();
      assert.equal((await fix.checks()).length, 0);
      assert.equal(await due(), 0);
      await rollback(308, 4);
      for (const id of [308, 310])
        await store.query(
          `INSERT INTO lux_deployment_events(rule_id,deployment_id,status_id,result)
         VALUES($1,98,$2,'skipped') ON CONFLICT DO NOTHING`,
          [rule, id],
        );
      await retry();
      assert.equal((await fix.request())?.deploymentId, "97");
      assert.equal((await fix.checks()).length, 1);
      assert.equal((await event(97)).fix_checks, 1);
    },
  );
  await t.test(
    "a pending event from before migration 111 recovers its revision on retry",
    async () => {
      const { store, rule, publish, finish, event } = await setup();
      const fix = await publish(72);
      await fix.merged(time());
      await pending310(store, rule);
      const before = revisionReads;
      await dispatch(noHostedWorkers);
      assert.equal((await event(95)).result, "queued");
      assert.equal(revisionReads - before, 1);
      assert.equal((await fix.checks()).length, 0);
      await finish(95);
      await dispatch(noHostedWorkers);
      await retry();
      assert.equal((await fix.request())?.deploymentId, "95");
      assert.equal((await fix.checks()).length, 1);
      assert.equal((await event(95)).fix_checks, 1);
      assert.equal(revisionReads - before, 1);
      assert.equal(await due(), 0);
    },
  );
  for (const provider of ["openai", "google", "anthropic"] as const) {
    for (const code of [
      "rate_limit_exceeded",
      "insufficient_quota",
      ...(provider === "openai"
        ? []
        : ["permission_denied", "access_throttle", "ambiguous"]),
      ...(provider === "google"
        ? [
            "header_request_info",
            "header_invalid",
            "header_quota",
            "header_billing",
            "header_unknown",
          ]
        : []),
      ...(provider === "anthropic"
        ? [
            "detail_ramp_limit_exceeded",
            "detail_contract_spend_limit_reached",
            "detail_enforced_spend_limit_reached",
            "detail_unknown",
          ]
        : []),
    ]) {
      await t.test(provider + " admission after " + code, async () => {
        const { store, rule, publish, deploy, finish, event } = await setup(
          false,
          "completed",
          provider,
        );
        const fix = await publish(73);
        await fix.merged(time());
        await deploy(96, time(1));
        await finish(96);
        const beforeFailures = refusals;
        failAccess = code === "access_throttle";
        providerFailure = failAccess ? "rate_limit_exceeded" : code;
        try {
          await dispatch(noHostedWorkers);
        } finally {
          providerFailure = undefined;
          failAccess = false;
        }
        if (provider !== "openai") assert.equal(refusals - beforeFailures, 1);
        assert.equal((await event(96)).fix_checks, 0);
        assert.equal((await fix.checks()).length, 0);
        const transient =
          code === "rate_limit_exceeded" ||
          code === "access_throttle" ||
          code === "header_request_info" ||
          code === "detail_ramp_limit_exceeded";
        const attempts = await store.query(
          "SELECT retry_at > now() AS delayed FROM lux_deployment_fix_attempts WHERE rule_id=$1 AND finding_id=$2",
          [rule, fix.issue],
        );
        assert.equal(attempts.rows[0].delayed, transient ? true : null);
        const before = reads;
        await retry();
        assert.equal(reads, before);
        await store.query(
          "UPDATE lux_deployment_fix_attempts SET retry_at=now() WHERE rule_id=$1 AND retry_at IS NOT NULL",
          [rule],
        );
        await dispatch(noHostedWorkers);
        await retry();
        assert.equal((await fix.checks()).length, transient ? 1 : 0);
        assert.equal((await event(96)).fix_checks, transient ? 1 : 0);
        assert.equal(await due(), 0);
      });
    }
  }
  await t.test(
    "a running Lux self-test releases the pending check when it finishes",
    async () => {
      const { store, owner, source, publish, deploy, finish, event } =
        await setup();
      const fix = await publish(74);
      await fix.merged(time());
      await deploy(97, time(1));
      await finish(97);
      const { snapshot } = await store.get("run", source);
      const blocker = await f.save(
        "run",
        {
          state: "running",
          agentId: randomUUID(),
          snapshot: {
            ...snapshot,
            project: { ...snapshot.project, origin: process.env.APP_ORIGIN },
          },
        },
        owner,
      );
      await retry();
      assert.equal((await fix.checks()).length, 0);
      assert.equal((await event(97)).fix_checks, 0);
      assert.equal(await due(), 0);
      await store.update("run", blocker, { state: "completed" });
      assert.equal(await due(), 1);
      await dispatch(noHostedWorkers);
      await retry();
      assert.equal((await fix.checks()).length, 1);
      assert.equal((await event(97)).fix_checks, 1);
      assert.equal(await due(), 0);
    },
  );
  for (const reason of ["blocked", "refused"]) {
    await t.test(
      "five " + reason + " manual requests leave room for a sixth",
      async () => {
        const { store, owner, publish, deploy, event, separateAgent } =
          await setup(false, reason === "refused" ? "failed" : "completed");
        if (reason === "refused") await separateAgent();
        const first = [];
        for (let i = 0; i < 5; i++) {
          const fix = await publish(80 + i);
          await markFindingFixed(store, fix.issue, owner);
          first.push(fix);
        }
        const sixth = await publish(85, merge, "other");
        await markFindingFixed(store, sixth.issue, owner);
        await deploy(98, time(1));
        assert.equal((await event(98)).result, "queued");
        for (const fix of first) {
          assert.equal((await fix.checks()).length, 0);
          assert.equal((await fix.request())?.autoCheckedAt, undefined);
        }
        assert.equal((await sixth.checks()).length, 1);
        assert.equal((await event(98)).fix_checks, 1);
        assert.equal(await due(), 0);
      },
    );
  }
  await t.test(
    "merged dispatch and manual admission contend for the fifth paid slot",
    async (t) => {
      const { store, owner, publish, deploy, event } = await setup();
      await store.query(
        "INSERT INTO lux_platform_limits(owner,concurrent_runs) VALUES('__platform__',10)",
      );
      t.after(async () => {
        duringComparison = undefined;
        await store.query(
          "DELETE FROM lux_platform_limits WHERE owner='__platform__'",
        );
      });
      for (const table of ["lux_limits", "lux_allowances"])
        await store.query(
          `INSERT INTO ${table}(owner,concurrent_runs) VALUES($1,10)`,
          [owner],
        );
      const manual = [];
      for (let i = 0; i < 5; i++) {
        if (i === 4) {
          const excluded = await publish(90, behind);
          await excluded.merged(time());
        }
        const fix = await publish(91 + i, merge, "role " + i);
        await markFindingFixed(store, fix.issue, owner);
        manual.push(fix);
      }
      const merged = await publish(96, merge, "merged");
      await merged.merged(time());
      // Hold the webhook's comparison while dispatch claims the last slot.
      let observed: number | undefined;
      duringComparison = async () => {
        duringComparison = undefined;
        observed = (await event(99)).fix_checks;
        await retry();
      };
      await deploy(99, time(1));
      assert.equal(observed, 4);
      assert.equal((await merged.checks()).length, 1);
      assert.deepEqual(
        await Promise.all(
          manual.map(async (fix) => (await fix.checks()).length),
        ),
        [1, 1, 1, 1, 0],
      );
      await deploy(99, time(1));
      await retry();
      assert.equal((await event(99)).fix_checks, 5);
      assert.equal((await store.active()).length, 6);
      assert.equal(await due(), 0);
    },
  );
  await t.test(
    "a merge without a repository id still needs a matching name and a post-merge deployment",
    async () => {
      const { publish, deploy, finish, event } = await setup();
      const fix = await publish(97);
      await fix.merged(time(2), repository, null);
      assert.equal((await fix.request())?.mergedRepositoryId, undefined);
      assert.equal((await fix.request())?.mergedRepository, repository);
      await deploy(101, time(1), merge, "success", 34, repository, {
        id: 401,
        created_at: time(3),
      });
      await finish(101);
      await deploy(102, time(4), merge, "success", 34, rename, {
        id: 402,
        created_at: time(5),
      });
      await finish(102);
      await dispatch(noHostedWorkers);
      assert.equal((await fix.checks()).length, 0);
      assert.equal((await event(101)).fix_checks, 0);
      assert.equal((await event(102)).fix_checks, 0);
      await deploy(103, time(6), merge, "success", 34, repository, {
        id: 403,
        created_at: time(7),
      });
      await finish(103);
      await dispatch(noHostedWorkers);
      assert.equal((await fix.checks()).length, 1);
      assert.equal((await fix.request())?.deploymentId, "103");
    },
  );
  await t.test(
    "the daily deployment run limit does not consume a fix check",
    async () => {
      const { store, rule, publish, deploy, finish, event } = await setup();
      await store.query(
        "UPDATE lux_deployment_rules SET max_runs_per_day=1 WHERE id=$1",
        [rule],
      );
      await deploy(13, time());
      await finish(13);
      const fix = await publish(24);
      await fix.merged(time(1));
      await deploy(14, time(2));
      assert.equal((await event(14)).result, "skipped");
      assert.match((await event(14)).reason, /Daily deployment run limit/);
      await dispatch(noHostedWorkers);
      assert.equal((await fix.checks()).length, 1);
      assert.equal((await event(14)).fix_checks, 1);
    },
  );
  await t.test(
    "a failed repository lookup leaves a successful deployment available for retry",
    async () => {
      const { publish, deploy, event } = await setup();
      const fix = await publish(40);
      await fix.merged(time());
      unavailable = true;
      try {
        await deploy(18, time(1));
      } finally {
        unavailable = false;
      }
      assert.equal((await event(18)).result, "skipped");
      assert.equal((await fix.checks()).length, 0);
      await dispatch(noHostedWorkers);
      assert.equal((await fix.checks()).length, 1);
      assert.equal((await event(18)).fix_checks, 1);
    },
  );
  await t.test(
    "revoked company automation cannot enqueue on retry",
    async () => {
      const { store, owner, publish, deploy, finish, event } =
        await setup(true);
      await store.query(
        "INSERT INTO lux_workspace_service_accounts(id,owner,name,role,purpose,created_by) VALUES(gen_random_uuid(),$1,'Automation','operator','automation',$2)",
        [owner, f.boss],
      );
      const fix = await publish(25);
      await fix.merged(time());
      await deploy(15, time(1));
      await finish(15);
      await store.query(
        "UPDATE lux_workspace_service_accounts SET revoked_at=now() WHERE owner=$1",
        [owner],
      );
      await dispatch(noHostedWorkers);
      assert.equal((await fix.checks()).length, 0);
      assert.equal((await event(15)).fix_checks, 0);
      assert.equal(await due(), 0);
    },
  );
  await t.test(
    "the platform cap prevents a check without spending a slot",
    async () => {
      const { store, publish, deploy, finish, event } = await setup();
      const fix = await publish(26);
      await fix.merged(time());
      await deploy(16, time(1));
      await finish(16);
      await store.query(
        "INSERT INTO lux_platform_limits(owner,monthly_cents) VALUES('__platform__',500)",
      );
      try {
        await dispatch(noHostedWorkers);
        assert.equal((await fix.checks()).length, 0);
        assert.equal((await event(16)).fix_checks, 0);
        assert.equal(
          (
            await store.query(
              "SELECT cents FROM lux_usage WHERE owner='__platform__'",
            )
          ).rows[0].cents,
          500,
        );
      } finally {
        await store.query(
          "DELETE FROM lux_platform_limits WHERE owner='__platform__'",
        );
      }
    },
  );
  await t.test(
    "a refused budget rolls back both admission and the deployment slot",
    async () => {
      const { store, owner, publish, deploy, finish, event } = await setup();
      await store.query(
        "INSERT INTO lux_limits(owner,monthly_cents) VALUES($1,500)",
        [owner],
      );
      const fix = await publish(26);
      await fix.merged(time());
      await deploy(16, time(1));
      await finish(16);
      await dispatch(noHostedWorkers);
      assert.equal((await fix.checks()).length, 0);
      assert.equal((await event(16)).fix_checks, 0);
      assert.equal(
        (
          await store.query("SELECT cents FROM lux_usage WHERE owner=$1", [
            owner,
          ])
        ).rows[0].cents,
        500,
      );
      assert.equal(await due(), 0);
    },
  );
  await t.test(
    "concurrent retries share five paid slots across one deployment",
    async () => {
      const { store, publish, deploy, finish, event } = await setup();
      const fixes = [];
      for (let i = 0; i < 6; i++) {
        const fix = await publish(30 + i);
        await fix.merged(time());
        fixes.push(fix);
      }
      await deploy(17, time(1));
      await finish(17);
      for (let n = 1; n <= 5; n++) {
        await Promise.all([retry(), retry()]);
        const active = await store.active();
        assert.equal(active.length, 1);
        assert.ok(active[0]!.nativeCheck || active[0]!.fixCheck);
        assert.equal((await event(17)).fix_checks, n);
        await store.update("run", active[0]!.id, { state: "completed" });
      }
      await retry();
      assert.equal((await store.active()).length, 0);
      const counts = await Promise.all(
        fixes.map(async (fix) => (await fix.checks()).length),
      );
      assert.deepEqual(counts.sort(), [0, 1, 1, 1, 1, 1]);
      assert.equal(await due(), 0);
    },
  );
  await t.test(
    "production checks still run after another customer's deployment fails",
    async () => {
      const ready = await setup();
      const fix = await ready.publish(40);
      await fix.merged(time());
      await ready.deploy(18, time(1));
      await ready.finish(18);
      assert.equal((await fix.checks()).length, 0);

      const failing = await setup();
      await failing.store.query(
        `INSERT INTO lux_deployment_events(rule_id,deployment_id,status_id,result,next_attempt_at,retry_agent_id,retry_installation_id,retry_repository)
         SELECT id,19,19,'pending',now(),agent_id,installation_id,repository_name FROM lux_deployment_rules WHERE id=$1`,
        [failing.rule],
      );
      await f.pool.query(
        `CREATE FUNCTION refuse_event() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN IF NEW.deployment_id=19 THEN RAISE EXCEPTION 'broken event'; END IF; RETURN NEW; END $$`,
      );
      await f.pool.query(
        "CREATE TRIGGER refuse_event BEFORE UPDATE ON lux_deployment_events FOR EACH ROW EXECUTE FUNCTION refuse_event()",
      );
      try {
        await assert.rejects(retry(), /broken event/);
      } finally {
        await f.pool.query("DROP FUNCTION refuse_event CASCADE");
      }
      assert.equal((await failing.event(19)).result, "pending");
      assert.equal((await fix.checks()).length, 1);
    },
  );
});
