// Real PostgreSQL, encrypted GitHub access, and the actual native artifact and
// publication boundaries. OpenAI/GitHub transports are synthetic: no paid calls,
// external branches or PRs. An encoded credential must never be published.
// The Lux app opens the pull request, not the person who connected GitHub:
// - every write uses the app's token, and only for this repository
// - someone who can't push there can't borrow the app's access to do it
// - without an app token nothing is written, and the fix stays retryable
import {
  blockedAccounts,
  externalAccounts,
  savedAddresses,
} from "./clerk-accounts.ts";
import test from "node:test";
import * as z from "zod";
import {
  repairRunPayloadSchema,
  repairSettingsSchema,
} from "../src/repair-plan.ts";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { mkdir, writeFile } from "node:fs/promises";
import { database, PostgresStore } from "../src/postgres.ts";
import { migrate } from "../scripts/migrate.ts";
import { seal } from "../src/secrets.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { AgentsAPI } from "../src/provider.ts";
import { retainNativeArtifacts } from "../src/native-artifacts.ts";
import { prepareRepair, repairRequesterId } from "../src/repair.ts";
import { withWorkspaceRequest } from "../src/workspace-request.ts";

test(
  "native repair artifacts publish once and reject encoded credentials",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const admin = new Pool({
      connectionString: process.env.LUX_TEST_DATABASE_URL,
    });
    const schema = `native_repair_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.toString(),
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      GITHUB_APP_ID: "7",
      GITHUB_APP_PRIVATE_KEY: generateKeyPairSync("rsa", {
        modulusLength: 2048,
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      }).privateKey,
    });
    const pool = database(),
      store = new PostgresStore(`workspace:${randomUUID()}`);
    const base = "a".repeat(40),
      commit = "b".repeat(40);
    let payload: unknown;
    let posts = 0;
    let readsFail = false;
    let canPush = true;
    let appTokenFails = false;
    const appTokens: unknown[] = [];
    let pullBody = "";
    let commitBody: unknown;
    const transport = globalThis.fetch;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init),
          u = new URL(request.url);
        if (u.hostname === "api.clerk.com") return transport(request);
        if (u.hostname === "api.openai.com")
          return u.pathname.endsWith("/content")
            ? new Response(JSON.stringify(payload))
            : Response.json({
                data: [
                  {
                    id: "repair-artifact",
                    session_id: "native-session",
                    turn_id: "turn",
                    path: "/workspace/outputs/repair.json",
                    size_bytes: JSON.stringify(payload).length,
                  },
                ],
                has_more: false,
              });
        assert.equal(u.hostname, "api.github.com");
        if (u.pathname === "/user/installations")
          return Response.json({
            installations: [
              {
                id: 42,
                permissions: { contents: "write", pull_requests: "write" },
              },
            ],
          });
        if (u.pathname === "/app/installations/42/access_tokens") {
          assert.match(
            request.headers.get("authorization") || "",
            /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/,
          );
          if (appTokenFails) return new Response("{}", { status: 503 });
          appTokens.push(await request.json());
          return Response.json({ token: "app-access" }, { status: 201 });
        }
        if (readsFail && u.pathname.startsWith("/repos/"))
          return new Response("{}", { status: 503 });
        if (u.pathname === "/repos/acme/shop") {
          assert.equal(
            request.headers.get("authorization"),
            "Bearer private-github-access",
            "The person's own access decides whether Lux may publish",
          );
          return Response.json({
            full_name: "acme/shop",
            default_branch: "main",
            private: false,
            permissions: { push: canPush },
          });
        }
        if (u.pathname.endsWith("/git/ref/heads/main"))
          return Response.json({ object: { sha: base } });
        if (u.pathname.startsWith("/repos/acme/shop/rules/branches/")) {
          assert.equal(request.method, "GET");
          assert.equal(
            request.headers.get("authorization"),
            "Bearer app-access",
          );
          return Response.json([]);
        }
        if (u.pathname === "/user/73")
          return Response.json({
            id: 73,
            login: "requester",
            type: "User",
            email: "private@example.test",
          });
        if (u.pathname.includes("/git/commits/") && request.method === "GET")
          return Response.json({ tree: { sha: "tree" } });
        if (request.method === "POST") {
          posts++;
          assert.equal(
            request.headers.get("authorization"),
            "Bearer app-access",
            "The Lux app makes every write",
          );
          if (u.pathname.endsWith("/pulls"))
            pullBody = (await request.json()).body;
          if (u.pathname.endsWith("/git/commits"))
            commitBody = await request.json();
          return Response.json(
            u.pathname.endsWith("/pulls")
              ? {
                  number: 123,
                  html_url: "https://github.com/acme/shop/pull/123",
                  draft: true,
                  head: { sha: commit },
                }
              : { sha: commit },
          );
        }
        throw Error(`Unexpected ${request.method} ${u.pathname}`);
      },
    );
    try {
      await migrate(pool);
      await store.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Shop','clerk:user_admin')",
        [store.owner],
      );
      await store.query(
        "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES(gen_random_uuid(),$1,'clerk:user_operator','operator'),(gen_random_uuid(),$1,'clerk:user_viewer','viewer')",
        [store.owner],
      );
      await store.query(
        "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,42,'gholtzap',1,$2)",
        [
          store.owner,
          seal("private-github-access", `${store.owner}:42:github:access`),
        ],
      );
      const project = await store.insert("project", {
        ...projectSchema.parse({ origin: "https://shop.example" }),
        repairSettings: repairSettingsSchema.parse({
          enabled: true,
          repository: "acme/shop",
          installationId: 42,
          maxMinutes: 10,
          maxCostCents: 100,
        }),
      });
      const agent = await store.insert(
        "agent",
        agentSchema.parse({ projectId: project.id }),
      );
      const source = await new Runner(store).startRun(agent.id);
      await store.update("run", source.id, { state: "completed" });
      const finding = await store.insert("finding", {
        runId: source.id,
        projectId: project.id,
        status: "confirmed",
        severity: "medium",
        title: "Keep the selected color",
        expected: "Green stays",
        actual: "Red appears",
        basis: "Latest explicit choice",
        surface: "/",
        steps: "Choose green",
        evidenceIds: [],
        fingerprint: "a".repeat(64),
        assertion: { field: "body", operator: "contains", value: "green" },
        verifiedAt: new Date().toISOString(),
      });
      const requester = (
        actor = "clerk:user_operator",
        installationId?: number,
      ) =>
        withWorkspaceRequest(
          new Request(
            `https://lux.example.test/api/findings/${finding.id}/repair`,
            {
              method: "POST",
              headers: { "x-lux-workspace": store.owner },
            },
          ),
          actor,
          undefined,
          (context) => repairRequesterId(store, context, installationId),
        );
      await assert.rejects(
        requester("clerk:user_viewer", 42),
        /role does not permit/,
      );
      const linked = {
        object: "external_account",
        id: "eac_1",
        provider: "oauth_github",
        provider_user_id: "73",
        verification: { status: "verified" },
      };
      const operator = "user_operator";
      blockedAccounts.add(operator);
      await assert.rejects(
        requester(undefined, 42),
        /Account access is disabled/,
      );
      blockedAccounts.delete(operator);
      savedAddresses.set(operator, "unavailable");
      assert.equal(await requester(undefined, 42), undefined);
      savedAddresses.delete(operator);
      assert.equal(
        await requester(undefined, 42),
        undefined,
        "Do not credit the installer",
      );
      externalAccounts.set(operator, [
        { ...linked, verification: { status: "unverified" } },
      ]);
      assert.equal(await requester(undefined, 42), undefined);
      externalAccounts.set(operator, [
        linked,
        { ...linked, provider_user_id: "75" },
      ]);
      assert.equal(await requester(undefined, 42), undefined);
      externalAccounts.set(operator, [linked]);
      assert.equal(
        await requester(),
        73,
        "A linked profile needs no upstream installation",
      );
      const id = await requester(undefined, 42);
      assert.equal(id, 73);
      let run = await new Runner(store).startRun(agent.id);
      run = await store.update("run", run.id, {
        execution: "openai_hosted",
        state: "running",
        sessionId: "native-session",
        repairRequesterId: id,
        repair: {
          findingId: finding.id,
          repository: "acme/shop",
          baseSha: base,
          startSha: base,
          branch: `lux/fix-${randomUUID()}`,
          title: "Keep the selected color",
          expected: "Green stays",
          actual: "Red appears",
          steps: "Choose green",
          revision: 1,
        },
      });
      const png = Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        Buffer.alloc(120),
      ]).toString("base64");
      const file = (path: string, content: string) => ({
        path,
        content: Buffer.from(content).toString("base64"),
        mode: "100644",
      });
      const valid = {
        summary: "Keep the selected color",
        description: "Choosing green retains green after reload.",
        kind: "image",
        focus: {
          before: { x: 1, y: 1, width: 10, height: 10 },
          after: { x: 1, y: 1, width: 10, height: 10 },
        },
        files: [
          file("src/app.ts", "export const color='green'"),
          file("scripts/lux-regression.mts", "throw new Error('fixture')"),
        ],
        media: {
          before: {
            path: `recordings/lux/${run.id}/before.png`,
            content: png,
            mode: "100644",
          },
          after: {
            path: `recordings/lux/${run.id}/after.png`,
            content: png,
            mode: "100644",
          },
        },
        checks: [
          { name: "before", code: 1, output: "AssertionError: red !== green" },
          ...["after", "test", "typecheck", "lint:ui"].map((name) => ({
            name,
            code: 0,
            output: "passed",
          })),
        ],
      };
      // The agent only knows the schema Lux gives it, so that schema must reject
      // what publication rejects. These names come from a real failed fix.
      const contract = repairRunPayloadSchema(run.id, undefined);
      const names = (checks: string[]) => ({
        ...valid,
        checks: checks.map((name, index) => ({
          ...valid.checks[index]!,
          name,
        })),
      });
      assert(
        contract.safeParse({ ...valid, checks: valid.checks.slice(0, 3) })
          .success,
      );
      assert(
        !contract.safeParse(
          names([
            "lux-regression (before fix)",
            "lux-regression (after fix)",
            "npm run test",
          ]),
        ).success,
      );
      assert(!contract.safeParse(names(["before", "after"])).success);
      assert(
        !contract.safeParse({
          ...names(["before", "after", "test"]),
          media: {
            ...valid.media,
            after: { ...valid.media.after, path: "outputs/after.png" },
          },
        }).success,
      );
      const published = JSON.stringify(z.toJSONSchema(contract));
      for (const required of [
        '"before"',
        '"after"',
        '"test"',
        `recordings/lux/${run.id}/before.png`,
        `recordings/lux/${run.id}/after.mp4`,
      ])
        assert(published.includes(required), required);
      payload = {
        ...valid,
        files: [file("src/app.ts", "private-target-value"), valid.files[1]],
      };
      await assert.rejects(
        retainNativeArtifacts(
          store,
          run,
          new AgentsAPI("sk-test-never-real"),
          "turn",
          ["private-target-value"],
        ),
        /credential/,
      );
      assert.equal(posts, 0);
      // A real agent once sent source as plain text. GitHub decodes anything
      // it is given, so the pull request replaced the file with garbage.
      const plainText = {
        ...valid,
        files: [
          { ...valid.files[0]!, content: "export const color = 'green';\n" },
          valid.files[1],
        ],
      };
      assert(!contract.safeParse(plainText).success);
      payload = plainText;
      await assert.rejects(
        retainNativeArtifacts(
          store,
          run,
          new AgentsAPI("sk-test-never-real"),
          "turn",
          [],
        ),
        /base64/i,
      );
      assert.equal(posts, 0);
      // The largest payload Lux accepts must still pass the encoding check.
      assert(
        contract.safeParse({
          ...valid,
          checks: valid.checks.slice(0, 3),
          media: {
            ...valid.media,
            after: {
              ...valid.media.after,
              content: Buffer.alloc(2_600_000, 7).toString("base64"),
            },
          },
        }).success,
      );
      payload = valid;
      // GitHub fails before anything is written, so the fix stays retryable:
      // by a person once the run ends, or by the next pass over this run.
      const retry = () =>
        prepareRepair(
          store,
          { findingId: finding.id, retry: true },
          async (path) =>
            path === "/repos/acme/shop"
              ? {
                  full_name: "acme/shop",
                  default_branch: "main",
                  permissions: { push: true },
                }
              : { object: { sha: base } },
        );
      readsFail = true;
      await assert.rejects(
        retainNativeArtifacts(
          store,
          run,
          new AgentsAPI("sk-test-never-real"),
          "turn",
          [],
        ),
        /could not verify/,
      );
      readsFail = false;
      const publish = () =>
        retainNativeArtifacts(
          store,
          run,
          new AgentsAPI("sk-test-never-real"),
          "turn",
          [],
        );
      appTokens.length = 0;
      canPush = false;
      await assert.rejects(publish(), /cannot push branches/);
      assert.equal(appTokens.length, 0);
      canPush = true;
      appTokenFails = true;
      await assert.rejects(publish(), /could not verify/);
      appTokenFails = false;
      assert.equal(posts, 0);
      await store.update("run", run.id, { state: "blocked" });
      assert.equal((await retry()).repair.revision, 2);
      await store.update("run", run.id, { repairPublishing: true });
      await assert.rejects(retry(), /cannot be retried automatically/);
      await store.update("run", run.id, {
        state: "running",
        repairPublishing: false,
      });
      await retainNativeArtifacts(
        store,
        run,
        new AgentsAPI("sk-test-never-real"),
        "turn",
        ["private-target-value"],
      );
      const saved = await store.get("run", run.id);
      assert.equal(saved.repairResult?.number, 123);
      assert.deepEqual(commitBody, {
        author: {
          name: "requester",
          email: "73+requester@users.noreply.github.com",
        },
        committer: {
          name: "Lux",
          email: "334267249+luxagent-dev[bot]@users.noreply.github.com",
        },
        message:
          "Keep the selected color\n\nCo-authored-by: Lux <334267249+luxagent-dev[bot]@users.noreply.github.com>",
        parents: [base],
        tree: commit,
      });
      assert.deepEqual(appTokens, [
        {
          repositories: ["shop"],
          permissions: { contents: "write", pull_requests: "write" },
        },
      ]);
      assert.match(
        pullBody,
        /Found and fixed by \[Lux\]\(https:\/\/luxagent\.dev\)/,
      );
      const checks = await store.forRun("evidence", run.id, false);
      assert.equal(
        checks.filter((item) => item.kind === "repair_check").length,
        5,
      );
      const count = posts;
      await retainNativeArtifacts(
        store,
        saved,
        new AgentsAPI("sk-test-never-real"),
        "turn",
        [],
      );
      assert.equal(posts, count);
      await mkdir("test-results/native-repair", { recursive: true });
      await writeFile(
        "test-results/native-repair/receipt.json",
        JSON.stringify(
          {
            passed: true,
            paidCalls: 0,
            publicationCount: 1,
            encodedCredentialRejected: true,
            openedBy: "app",
            runId: run.id,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
