import { Pool } from "pg";
import { historicalWorker } from "./historical-worker.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { database, PostgresStore } from "../src/postgres.ts";
import { migrate } from "../scripts/migrate.ts";
import { hostedAPI, failure, csrf } from "../src/hosted-api.ts";
import { workerAPI } from "../src/worker-api.ts";
import {
  enqueueAutomaticRepairs,
  enqueueRepairFeedback,
} from "../src/repair-dispatch.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { seal, unseal } from "../src/secrets.ts";
import { WORKER_PROTOCOL } from "../src/worker-protocol.ts";
import { AgentsAPI } from "../src/provider.ts";

test(
  "confirmed finding enters bounded repair job through the production API; worker credentials, repeats and feedback stay scoped",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url });
    const schema = `repair_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: isolated.toString(),
      LUX_RUNTIME: "hosted",
      LUX_TEST_TRANSPORT: "1",
      APP_ORIGIN: "https://lux.example.test",
      LUX_CSRF_SECRET: "fixture",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "fixture",
      CLERK_SECRET_KEY: "fixture",
      CLERK_WEBHOOK_SIGNING_SECRET: "fixture",
      CRON_SECRET: "fixture",
      S3_BUCKET: "fixture",
      AWS_REGION: "us-east-1",
    });
    delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
    const pool = database();
    await migrate(pool);
    const owner = "clerk:user_" + randomUUID();
    const store = new PostgresStore(owner);
    const originalFetch = globalThis.fetch;
    const base = "a".repeat(40),
      commit = "d".repeat(40);
    const githubCalls: any[] = [];
    let comments: any[] = [];
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.url.startsWith("https://api.openai.com/"))
        return originalFetch(input, init);
      if (req.url.startsWith("https://api.github.com/")) {
        githubCalls.push({
          path: new URL(req.url).pathname,
          method: req.method,
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        const path = new URL(req.url).pathname;
        let data: any = {};
        if (path === "/user/installations")
          data = {
            installations: [
              {
                id: 42,
                permissions: { contents: "write", pull_requests: "write" },
              },
            ],
          };
        else if (path === "/repos/acme/shop")
          data = {
            full_name: "acme/shop",
            private: false,
            default_branch: "main",
            permissions: { push: true },
          };
        else if (path.endsWith("/git/ref/heads/main"))
          data = { object: { sha: base } };
        else if (path.includes("/collaborators/"))
          data = { permission: "admin" };
        else if (path.endsWith("/comments")) data = comments;
        else if (path.endsWith("/pulls/123"))
          data = {
            number: 123,
            title: "Repair checkout",
            html_url: "https://github.com/acme/shop/pull/123",
            created_at: "2026-10-27T00:00:00Z",
            user: { login: "lux" },
            state: "open",
            head: { sha: commit, ref: "lux/fix-" + finding.id },
            base: { ref: "main", repo: { full_name: "acme/shop" } },
          };
        return Response.json(data);
      }
      throw new Error("Unexpected network access: " + req.url);
    };
    let finding: any;
    try {
      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [owner, seal("sk-test-repair-only", `${owner}:openai`)],
      );
      await store.query(
        "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,42,'gholtzap',1,$2)",
        [owner, seal("private-github-value", `${owner}:42:github:access`)],
      );
      const project = await store.insert(
        "project",
        projectSchema.parse({
          origin: "https://shop.example",
          mcps: [
            {
              name: "inbox",
              url: "https://mcp.example/mcp",
              apiToken: "Inbox token",
              tools: ["read"],
            },
          ],
        }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          mode: "first",
          projectId: project.id,
          execution: "local_worker",
          apiCredentials: ["Shop admin"],
          inputFiles: [randomUUID()],
          maxMinutes: 5,
          maxActions: 40,
        }),
      );
      const source = await store.insert("run", {
        agentId: agent.id,
        snapshot: { project, agent },
        state: "completed",
        phase: "verify",
        actions: 2,
        deadline: Date.now(),
        cleanPasses: 0,
        discoveryVersion: 0,
        verifierSessionIds: [],
      });
      const access = {
        owner,
        id: "test",
        scopes: ["read", "run", "credentials"],
      };
      const request = async (
        path: string,
        method = "GET",
        body?: any,
        who = access,
      ) => {
        try {
          return await hostedAPI(
            new Request("https://lux.example.test/api/v1" + path, {
              method,
              headers: { "content-type": "application/json" },
              ...(body ? { body: JSON.stringify(body) } : {}),
            }),
            who.owner,
            who,
            new PostgresStore(who.owner),
          );
        } catch (e) {
          return failure(e);
        }
      };
      assert.equal(
        (
          await request(
            `/projects/${project.id}/repairs`,
            "PUT",
            {
              enabled: true,
              repository: "acme/shop",
              installationId: 42,
              maxMinutes: 5,
              maxCostCents: 50,
            },
            { ...access, scopes: ["write"] },
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await request(`/projects/${project.id}/repairs`, "PUT", {
            enabled: true,
            repository: "acme/shop",
            installationId: 42,
            maxMinutes: 5,
            maxCostCents: 50,
          })
        ).status,
        200,
      );
      const enabledAt = (await store.get("project", project.id))
        .repairEnabledAt;
      assert(enabledAt);
      await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(
        (
          await request(`/projects/${project.id}/repairs`, "PUT", {
            enabled: true,
            repository: "acme/shop",
            installationId: 42,
            maxMinutes: 6,
            maxCostCents: 50,
          })
        ).status,
        200,
      );
      assert.equal(
        (await store.get("project", project.id)).repairEnabledAt,
        enabledAt,
      );
      finding = await store.insert("finding", {
        runId: source.id,
        projectId: project.id,
        status: "suspected",
        severity: "medium",
        title: "Keep the latest color",
        expected: "Green remains selected",
        actual: "Red replaces green",
        basis: "Latest explicit choice",
        surface: "/",
        steps: "Paste red, then green",
        evidenceIds: [],
        fingerprint: "a".repeat(64),
        assertion: { field: "body", operator: "contains", value: "green" },
        verifiedAt: new Date().toISOString(),
      });
      assert.equal(
        (await request(`/findings/${finding.id}/repair`, "POST", {})).status,
        409,
      );
      await store.update("finding", finding.id, { status: "confirmed" });
      await store.query(
        "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,expires_at,state) VALUES($1,$2,'fixture','fixture',$3,now()+interval '5 minutes','active')",
        [source.id, owner, randomUUID()],
      );
      assert.equal(
        await enqueueAutomaticRepairs(store),
        0,
        "Wait until the source worker is retired.",
      );
      assert.equal(
        (await store.get("finding", finding.id)).repairAutoAttemptedAt,
        undefined,
      );
      await store.query("UPDATE lux_jobs SET state='retired' WHERE run_id=$1", [
        source.id,
      ]);
      // A newer version saved these. This version reads and keeps them, and
      // leaves a bug they may rule out to a person, without using up its try.
      const before = await store.get("project", project.id);
      for (const limits of [
        { manualOnly: true },
        { minimumSeverity: "critical" },
        { findingType: "regression" },
        { dailyLimit: 1 },
        { dailyBudgetCents: 500 },
        { agentRules: { [agent.id]: "manual" } },
      ] as const) {
        const repairSettings = { ...before.repairSettings!, ...limits };
        await store.update("project", project.id, { repairSettings });
        const read = await request(`/projects/${project.id}/repairs`);
        assert.equal(read.status, 200, JSON.stringify(limits));
        const { settings } = (await read.json()) as { settings: object };
        assert.deepEqual(settings, repairSettings);
        assert.equal(await enqueueAutomaticRepairs(store), 0);
        // The settings form sends back everything it read.
        const saved = await request(`/projects/${project.id}/repairs`, "PUT", {
          ...settings,
          maxMinutes: 7,
        });
        assert.equal(saved.status, 200);
        const after = await store.get("project", project.id);
        assert.deepEqual(after.repairSettings, {
          ...repairSettings,
          maxMinutes: 7,
        });
        assert.equal(!after.repairEnabledAt, "manualOnly" in limits);
        await store.update("project", project.id, {
          repairSettings: before.repairSettings,
          repairEnabledAt: before.repairEnabledAt,
        });
      }
      await store.update("run", source.id, { fixPreference: "manual" });
      assert.equal(await enqueueAutomaticRepairs(store), 0);
      await store.update("run", source.id, { fixPreference: undefined });
      assert.equal(
        (await store.get("finding", finding.id)).repairAutoAttemptedAt,
        undefined,
      );
      // Choices that rule out nothing leave automatic fixes on.
      await store.update("project", project.id, {
        repairSettings: {
          ...before.repairSettings!,
          manualOnly: false,
          minimumSeverity: "low",
          dailyLimit: 3,
          agentRules: {},
        },
      });
      const queued = await enqueueAutomaticRepairs(store);
      assert.equal(queued, 1);
      assert.equal(await enqueueAutomaticRepairs(store), 0);
      const repairs = (await store.list("run")).filter((r) => r.repair);
      assert.equal(repairs.length, 1);
      const repair = repairs[0]!;
      assert.equal(repair.repairRequesterId, undefined);
      assert.equal(repair.snapshot.agent.maxMinutes, 6);
      assert.equal(repair.snapshot.agent.maxCostCents, 50);
      assert.equal(repair.repair!.baseSha, base);
      // Fix runs execute repository code, so they get the hosted sandbox and no secrets.
      assert.equal(repair.execution, "openai_hosted");
      assert.equal(repair.snapshot.agent.execution, "openai_hosted");
      assert.equal(repair.snapshot.agent.apiCredentials, undefined);
      assert.equal(repair.snapshot.agent.inputFiles, undefined);
      assert.deepEqual(repair.snapshot.project.mcps, []);
      assert.equal(repair.model, "gpt-6.2-sol");
      assert(repair.prompts!.explore.includes("fix one reported bug"));
      assert.equal(
        (await request(`/findings/${finding.id}/repair`, "POST", {})).status,
        409,
      );
      assert.equal(
        (
          await request(`/projects/${project.id}/repairs`, "GET", undefined, {
            ...access,
            owner: "repair-other:" + randomUUID(),
          })
        ).status,
        404,
      );
      const statusResponse = await request(
        `/projects/${project.id}/repairs`,
        "GET",
      );
      assert.equal(statusResponse.status, 200);
      const status = (await statusResponse.json()) as {
        attempts: { id: string; createdAt: string; maxMinutes: number }[];
      };
      const attempt = status.attempts.find((item) => item.id === repair.id)!;
      assert.equal(attempt.createdAt, repair.createdAt);
      assert.equal(attempt.maxMinutes, repair.snapshot.agent.maxMinutes);
      await historicalWorker(store, repair);
      const job = (
        await store.query("SELECT * FROM lux_jobs WHERE run_id=$1", [repair.id])
      ).rows[0]!;
      await store.query("UPDATE lux_jobs SET state='active' WHERE run_id=$1", [
        repair.id,
      ]);
      const token = unseal(job.token_box, repair.id);
      const rpc = async (operation: string, method: string, args: any[]) => {
        try {
          return await workerAPI(
            new Request("https://lux.example.test/api/worker/" + operation, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: "Bearer " + token,
              },
              body: JSON.stringify({
                runId: repair.id,
                requestId: randomUUID(),
                method,
                args,
              }),
            }),
            operation,
            new AgentsAPI("never-use"),
          );
        } catch (e) {
          return failure(e);
        }
      };
      const boot = await rpc("bootstrap", "get", [
        WORKER_PROTOCOL,
        "verify-fix-v1",
        "login-credentials-v1",
        "continue-run-v1",
        "software-computer-v1",
        "repair-v1",
      ]);
      assert.equal(boot.status, 200);
      const bootBody = await boot.json();
      assert.deepEqual(bootBody.value.credentials, {});
      assert(!JSON.stringify(bootBody).includes("private-github-value"));
      assert.equal(
        (
          await rpc("store", "update", [
            "run",
            repair.id,
            { repairRequesterId: 19 },
          ])
        ).status,
        400,
      );
      assert.equal(
        (
          await rpc("store", "update", [
            "run",
            repair.id,
            {
              repairResult: {
                number: 999,
                url: "https://evil.test",
                commit,
                state: "draft",
              },
            },
          ])
        ).status,
        403,
      );
      await store.update("run", repair.id, {
        state: "completed",
        repairResult: {
          number: 123,
          url: "https://github.com/acme/shop/pull/123",
          commit,
          state: "draft",
        },
      });
      await store.query("UPDATE lux_jobs SET state='retired' WHERE run_id=$1", [
        repair.id,
      ]);
      comments = [
        {
          id: 81,
          user: { login: "gholtzap" },
          body: `Changes requested for commit ${commit}:\n\nKeep the selected color on reload too.\n\n<!-- lux-review:${"b".repeat(64)} -->`,
        },
      ];
      await enqueueRepairFeedback(store);
      const updated = (await store.list("run")).filter((r) => r.repair);
      assert.equal(updated.length, 2);
      assert.equal(updated[0]!.repair!.pullNumber, 123);
      assert.equal(updated[0]!.repair!.startSha, commit);
      assert.equal(updated[0]!.repair!.revision, 2);
      assert.equal(updated[0]!.repairRequesterId, undefined);
      assert.equal(
        updated[0]!.repair!.feedback,
        "Keep the selected color on reload too.",
      );
      await enqueueRepairFeedback(store);
      assert.equal((await store.list("run")).filter((r) => r.repair).length, 2);
      await store.update("run", updated[0]!.id, { state: "failed" });
      await store.query("UPDATE lux_jobs SET state='retired' WHERE run_id=$1", [
        updated[0]!.id,
      ]);
      const path = `/findings/${finding.id}/repair`;
      assert.equal(
        (await request(path, "POST", { retry: true, repairRequesterId: 19 }))
          .status,
        400,
      );
      const manual = await hostedAPI(
        new Request("https://lux.example.test/api" + path, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://lux.example.test",
            "x-lux-csrf": csrf(owner),
          },
          body: JSON.stringify({ retry: true }),
        }),
        owner,
      );
      assert.equal(manual.status, 201);
      const retry = await store.get("run", (await manual.json()).id);
      assert.equal(retry.repairRequesterId, 1);
      assert.equal(retry.repair!.revision, 3);
      await mkdir("artifacts/repair", { recursive: true });
      await writeFile(
        "artifacts/repair/api-report.json",
        JSON.stringify(
          {
            confirmedOnly: true,
            automaticAttempts: 1,
            feedbackRevision: 2,
            workerCredentials: "not forwarded",
            crossOwnerDenied: true,
            scopeDenied: true,
            duplicateJobs: 0,
            modelCalls: 0,
            githubWrites: githubCalls.filter((c) => c.method !== "GET").length,
          },
          null,
          2,
        ),
      );
    } finally {
      globalThis.fetch = originalFetch;
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
