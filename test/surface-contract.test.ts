// Exercise the same customer operations through their public adapters. Chat
// delivery and the provider are local fixtures; no messages or paid calls occur.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI, csrf, failure } from "../src/hosted-api.ts";
import {
  createToken,
  authenticateCustomer,
  requiredScope,
} from "../src/customer-access.ts";
import { customerRequest } from "../src/customer-requests.ts";
import { customerGuide } from "../src/customer-guide.ts";
import { callCustomerTool, mcpOperations } from "../src/customer-mcp.ts";
import { executeChatCommand } from "../src/chat-commands.ts";
import { saveConnectedWebhook } from "../src/outgoing-webhook.ts";
import { seal } from "../src/secrets.ts";
import { saveAutonomousFindings } from "../src/autonomous-findings.ts";

test(
  "customer operations agree across web HTTP, REST, MCP, CLI, Slack and Discord",
  { skip: !process.env.LUX_TEST_DATABASE_URL, timeout: 60000 },
  async () => {
    const source = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(source.pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: source.toString() });
    const schema = `surfaces_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    source.searchParams.set("options", `-c search_path=${schema}`);
    // Evidence storage is local and empty, whatever this shell is set up for.
    const storage = createServer((request, response) => {
      request.resume();
      response
        .writeHead(200, { "Content-Type": "application/xml" })
        .end(
          "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
        );
    });
    await new Promise<void>((resolve) =>
      storage.listen(0, "127.0.0.1", resolve),
    );
    const storageAddress = storage.address();
    assert(storageAddress && typeof storageAddress !== "string");
    Object.assign(process.env, {
      S3_BUCKET: "lux-test",
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "test",
      AWS_SECRET_ACCESS_KEY: "test",
      AWS_SESSION_TOKEN: "",
      AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${storageAddress.port}`,
      DATABASE_URL: source.toString(),
      APP_ORIGIN: "https://lux.test",
      LUX_RUNTIME: "hosted",
      LUX_TEST_TRANSPORT: "1",
      LUX_HOSTED_ANTHROPIC_API_KEY: "",
      LUX_CSRF_SECRET: "surface-test",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "test",
      CLERK_SECRET_KEY: "test",
      CLERK_WEBHOOK_SIGNING_SECRET: "test",
      CRON_SECRET: "test",
    });
    const pool = database();
    const server = createServer(async (incoming, outgoing) => {
      try {
        const parts: Buffer[] = [];
        for await (const part of incoming) parts.push(part);
        const request = new Request("https://lux.test" + incoming.url, {
          method: incoming.method,
          headers: incoming.headers as Record<string, string>,
          body: parts.length ? Buffer.concat(parts) : undefined,
        });
        const fixtureOwner = incoming.headers["x-fixture-web-owner"] as
          | string
          | undefined;
        const access = fixtureOwner
          ? undefined
          : await authenticateCustomer(request);
        const owner = fixtureOwner || access!.owner;
        const response = access
          ? await customerRequest(request, access, (buffered, store) =>
              hostedAPI(buffered, owner, access, store),
            )
          : await hostedAPI(request, owner);
        outgoing.writeHead(
          response.status,
          Object.fromEntries(response.headers),
        );
        outgoing.end(Buffer.from(await response.arrayBuffer()));
      } catch (error) {
        const response = failure(error);
        outgoing.writeHead(
          response.status,
          Object.fromEntries(response.headers),
        );
        outgoing.end(await response.text());
      }
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    assert(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    const receipts: Record<string, unknown>[] = [];
    try {
      await migrate(pool);
      for (const [method, path, permission] of customerGuide.operations) {
        assert.equal(requiredScope(method!, path!), permission);
        assert.equal(requiredScope(method!, `/api${path}`), permission);
        assert.equal(requiredScope(method!, `/api/v1${path}`), permission);
      }
      for (const surface of [
        "web HTTP",
        "REST",
        "MCP",
        "CLI",
        "Slack",
        "Discord",
      ] as const) {
        const owner = `clerk:surface_${randomUUID()}`,
          store = new PostgresStore(owner);
        const grant = await createToken(store, {
          name: "Surface contract",
          scopes: ["read", "write", "run", "cleanup", "credentials"],
          expiresInDays: 1,
        });
        const access = await authenticateCustomer(
          new Request("https://lux.test/api/v1", {
            headers: { authorization: `Bearer ${grant.token}` },
          }),
        );
        await store.query(
          "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
          [owner, seal("sk-test-surface", `${owner}:openai`)],
        );
        const chat = {
          kind:
            surface === "Discord" ? ("discord" as const) : ("slack" as const),
          userId: surface === "Discord" ? "222222222222222222" : "U12345678",
          workspaceId: surface === "Discord" ? "111111111111111111" : "T123",
          channelId: surface === "Discord" ? "333333333333333333" : "C123",
        };
        if (surface === "Slack" || surface === "Discord") {
          await saveConnectedWebhook(
            store,
            chat.kind,
            chat.kind === "slack"
              ? "https://hooks.slack.com/services/T123/B123/secret"
              : "https://discord.com/api/webhooks/123456789012345678/secret",
            {
              connectedUserId: chat.userId,
              channelName: "Fixture",
              workspaceName: "Fixture",
              channelId: chat.channelId,
              ...(chat.kind === "slack"
                ? { teamId: chat.workspaceId, botToken: "xoxb-test" }
                : { guildId: chat.workspaceId }),
              mentionMe: false,
            },
          );
          await store.query(
            "UPDATE lux_webhooks SET slack_mentions_enabled=true WHERE owner=$1",
            [owner],
          );
        }
        const exercised: string[] = [];
        const invoke = async (
          operation: string,
          method: string,
          path: string,
          body?: unknown,
          key = randomUUID(),
        ) => {
          let result: unknown;
          if (surface === "CLI") {
            const args = [
              "scripts/lux.mjs",
              method,
              path,
              ...(body === undefined ? [] : ["--data", JSON.stringify(body)]),
              ...(["POST", "PATCH"].includes(method)
                ? ["--idempotency-key", key]
                : []),
            ];
            result = JSON.parse(
              (
                await promisify(execFile)(process.execPath, args, {
                  env: {
                    ...process.env,
                    LUX_URL: origin,
                    LUX_API_TOKEN: grant.token,
                  },
                  timeout: 10000,
                })
              ).stdout,
            );
          } else if (surface === "MCP") {
            const entry = mcpOperations.find(
              (item) =>
                item.method === method &&
                new RegExp(
                  "^" + item.path.replace("{id}", "[a-f0-9-]{36}") + "$",
                ).test(path),
            );
            assert(entry, path);
            const id = path.match(
              /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/,
            )?.[0];
            const args = {
              ...(id ? { id } : {}),
              ...(body === undefined ? {} : { body }),
              ...(entry.tool.inputSchema.required.includes("idempotencyKey")
                ? { idempotencyKey: key }
                : {}),
            };
            const response = await callCustomerTool(
              entry.tool.name,
              args,
              access,
            );
            assert(!response.isError, JSON.stringify(response));
            result = JSON.parse(
              response.content[0]!.type === "text"
                ? response.content[0]!.text
                : "null",
            ).result;
          } else if (surface === "Slack" || surface === "Discord") {
            result = await executeChatCommand({
              ...chat,
              messageId: key,
              text: `api ${method} ${path}${body === undefined ? "" : " " + JSON.stringify(body)}`,
            });
          } else {
            const web = surface === "web HTTP";
            const response = await fetch(
              `${origin}/api${web ? "" : "/v1"}${path}`,
              {
                method,
                headers: {
                  "content-type": "application/json",
                  "idempotency-key": key,
                  ...(web
                    ? {
                        origin: "https://lux.test",
                        "x-lux-csrf": csrf(owner),
                        "x-fixture-web-owner": owner,
                      }
                    : { authorization: `Bearer ${grant.token}` }),
                },
                body: body === undefined ? undefined : JSON.stringify(body),
              },
            );
            result = await response.json();
            assert(response.ok, JSON.stringify(result));
          }
          exercised.push(operation);
          return result;
        };
        await invoke("setup", "POST", "/setup", {
          project: { origin: "https://target.example.test" },
        });
        const project = (await store.list("project"))[0]!,
          agent = (await store.list("agent"))[0]!;
        const launchKey = randomUUID();
        await invoke(
          "launch",
          "POST",
          `/agents/${agent.id}/runs`,
          {},
          launchKey,
        );
        if (surface !== "web HTTP")
          await invoke(
            "launch retry",
            "POST",
            `/agents/${agent.id}/runs`,
            {},
            launchKey,
          );
        assert.equal((await store.list("run")).length, 1);
        const run = (await store.list("run"))[0]!;
        await invoke("guide", "POST", `/runs/${run.id}/control`, {
          command: "message",
          message: "Check address persistence.",
        });
        await invoke("pause", "POST", `/runs/${run.id}/control`, {
          command: "pause",
        });
        assert.equal((await store.get("run", run.id)).state, "pausing");
        // Simulate the external session acknowledging pause; no paid session starts.
        await store.update("run", run.id, { state: "paused" });
        await invoke("resume", "POST", `/runs/${run.id}/control`, {
          command: "resume",
        });
        assert.equal((await store.get("run", run.id)).state, "queued");
        await invoke("stop", "POST", `/runs/${run.id}/control`, {
          command: "stop",
        });
        await store.update("run", run.id, { state: "stopped" });
        await saveAutonomousFindings(
          store,
          await store.get("run", run.id),
          JSON.stringify({
            findings: [
              {
                title: "Apartment missing after reload",
                severity: "medium",
                surface: project.origin,
                impact: "Incomplete delivery address",
                expected: "Apartment persists",
                actual: "Apartment is empty",
                steps: "Save an apartment, then reload",
                suggestedFix: "Persist apartment",
                evidence: "Repeated save and reload omitted the apartment",
              },
            ],
            blockers: [],
          }),
          [],
        );
        const finding = (await store.forRun("finding", run.id))[0]!;
        await invoke("triage", "PUT", `/findings/${finding.id}/queue`, {
          priority: "high",
        });
        assert.equal((await store.get("finding", finding.id)).priority, "high");
        await invoke(
          "save regression",
          "POST",
          `/findings/${finding.id}/regression`,
          {},
        );
        assert(
          (await store.list("agent")).some(
            (item) => item.nativeRegression?.findingId === finding.id,
          ),
        );
        await invoke(
          "check fix",
          "POST",
          `/findings/${finding.id}/verify-fix`,
          {},
        );
        const fix = (await store.list("run")).find((item) => item.nativeCheck)!;
        assert(fix);
        await invoke("stop fix check", "POST", `/runs/${fix.id}/control`, {
          command: "stop",
        });
        await store.update("run", fix.id, { state: "stopped" });
        await invoke("continue", "POST", `/runs/${run.id}/continue`, {
          requestId: randomUUID(),
          expectedContinuation: 0,
          additionalActions: 1,
          additionalMinutes: 1,
          maxCostCents: 250,
        });
        assert.equal((await store.get("run", run.id)).state, "queued");
        await invoke("stop continuation", "POST", `/runs/${run.id}/control`, {
          command: "stop",
        });
        await store.update("run", run.id, { state: "stopped" });
        for (const saved of await store.list("agent"))
          await invoke("delete agent", "DELETE", `/agents/${saved.id}`);
        await invoke("delete project", "DELETE", `/projects/${project.id}`);
        assert.equal((await store.list("agent")).length, 0);
        assert.equal((await store.list("project")).length, 0);
        // Every published permission is enforced before resource or body handling.
        for (const [method, path, permission] of customerGuide.operations) {
          if (
            path === "/" ||
            path?.includes("billing") ||
            path?.includes("operator")
          )
            continue;
          await assert.rejects(
            hostedAPI(
              new Request(
                `https://lux.test/api/v1${path!.replace("{id}", randomUUID())}`,
                { method },
              ),
              owner,
              {
                ...access,
                scopes: access.scopes.filter((scope) => scope !== permission),
              },
            ),
            /does not permit|signed-in browser/,
          );
        }
        await assert.rejects(
          hostedAPI(
            new Request(`https://lux.test/api/v1/runs/${run.id}`),
            "clerk:outsider",
            { ...access, owner: "clerk:outsider" },
          ),
          /not found/i,
        );
        receipts.push({
          surface,
          exercised,
          permissionBoundary: true,
          ownership: true,
          cleanup: true,
          limitations:
            surface === "web HTTP"
              ? "HTTP contract; rendered Next/Clerk UI is exercised by hosted-browser.ts"
              : surface === "Slack" || surface === "Discord"
                ? "Local adapter; no messages delivered. Large exports require API/CLI. Credential entry and consent remain in the browser/authenticated CLI."
                : null,
        });
      }
      await mkdir("test-results/readiness-f06", { recursive: true });
      await writeFile(
        "test-results/readiness-f06/receipt.json",
        JSON.stringify(
          {
            passed: true,
            provider:
              "No sessions created; external acknowledgements seeded as fixtures",
            surfaces: receipts,
          },
          null,
          2,
        ),
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      storage.closeAllConnections();
      await new Promise<void>((resolve) => storage.close(() => resolve()));
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
