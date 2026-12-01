// Failures: token plaintext reaches session configuration or logs; an unselected
// token is delivered; concurrent dispatch duplicates a vault/session; failed or
// uncertain creates leak a vault; Stop/account deletion/key removal outrun vault
// cleanup; a completedAt:null run permits rotation; numeric hosts bypass policy.
// Real PostgreSQL and dispatcher; only OpenAI HTTP responses are synthetic.
import test from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { Runner } from "../src/runner.ts";
import { command } from "../src/hosted-runs.ts";
import { dispatchVanilla } from "../src/vanilla.ts";
import {
  requestAccountDeletion,
  eraseDeletedAccountKey,
} from "../src/account-openai.ts";
import { modelTraceSecrets } from "../src/traces.ts";
import { AgentsAPI } from "../src/provider.ts";
import { seal } from "../src/secrets.ts";
import {
  apiCredentialSchema,
  apiCredentialVariable,
  saveApiCredential,
} from "../src/api-credentials.ts";
import { evaluateRunCleanup } from "../src/run-cleanup.ts";

test("API token hosts reject numeric URL aliases", () => {
  for (const host of ["127.1", "0177.0.0.1", "0x7f.0.0.1", "2130706433."])
    assert.throws(() =>
      apiCredentialSchema.parse({ name: "test", value: "test", hosts: [host] }),
    );
});

test(
  "selected tokens use a private attempt vault and deletion waits for cleanup",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `vault_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const objects = new Map<string, Buffer>();
    const bucket = createServer(async (req, res) => {
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        objects.set(req.url!, Buffer.concat(chunks));
        res.end();
      } else if (req.method === "GET" && objects.has(req.url!)) {
        res.end(objects.get(req.url!));
      } else if (req.method === "DELETE") {
        objects.delete(req.url!);
        res.end();
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolve) =>
      bucket.listen(0, "127.0.0.1", resolve),
    );
    const address = bucket.address();
    assert(address && typeof address === "object");
    process.env.S3_BUCKET = "lux-test";
    process.env.AWS_REGION = "us-east-1";
    process.env.AWS_ACCESS_KEY_ID = "test-only";
    process.env.AWS_SECRET_ACCESS_KEY = "test-only";
    process.env.AWS_ENDPOINT_URL_S3 = `http://127.0.0.1:${address.port}`;
    const pool = database();
    const store = new PostgresStore(`clerk:vault_${randomUUID()}`);
    const api = new AgentsAPI("sk-test-never-real");
    const calls: { method: string; path: string; body?: any }[] = [];
    const vaults = new Map<
      string,
      { id: string; metadata: Record<string, string> }
    >();
    const sessions = new Map<
      string,
      {
        id: string;
        status: string;
        usage: null;
        metadata: Record<string, string>;
      }
    >();
    let failDelete = false;
    let cleanupSession: string | undefined;
    let loseCreateReply = false;
    let failCredential = false;
    let holdSession:
      | { started: () => void; released: Promise<void> }
      | undefined;
    let holdDelete:
      | { started: () => void; released: Promise<void> }
      | undefined;
    let holdCredential:
      | { started: () => void; released: Promise<void> }
      | undefined;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init),
          parsed = new URL(request.url),
          path = parsed.pathname;
        assert.equal(parsed.hostname, "api.openai.com");
        const body =
          request.method === "POST" ? await request.json() : undefined;
        calls.push({ method: request.method, path, ...(body ? { body } : {}) });
        if (path === "/v1/vaults" && request.method === "POST") {
          const vault = {
            id: `vault_${vaults.size + calls.length}`,
            metadata: body.metadata,
          };
          vaults.set(vault.id, vault);
          if (loseCreateReply) {
            loseCreateReply = false;
            throw new TypeError("simulated lost reply");
          }
          return Response.json(vault);
        }
        if (path === "/v1/vaults") {
          const filters = [...parsed.searchParams].filter(([key]) =>
            key.startsWith("metadata["),
          );
          return Response.json({
            data: [...vaults.values()].filter((v) =>
              filters.every(
                ([key, value]) => v.metadata[key.slice(9, -1)] === value,
              ),
            ),
            has_more: false,
          });
        }
        if (/\/vaults\/[^/]+\/credentials$/.test(path)) {
          if (holdCredential) {
            holdCredential.started();
            await holdCredential.released;
          }
          if (failCredential)
            return Response.json(
              { error: { message: "synthetic denied credential" } },
              { status: 403 },
            );
          return Response.json({ id: `credential_${calls.length}` });
        }
        if (path.startsWith("/v1/vaults/") && request.method === "DELETE") {
          if (failDelete)
            return Response.json(
              { error: { message: "synthetic unavailable" } },
              { status: 503 },
            );
          const id = path.split("/").at(-1)!;
          vaults.delete(id);
          if (holdDelete) {
            const held = holdDelete;
            holdDelete = undefined;
            held.started();
            await held.released;
          }
          return Response.json({ id, deleted: true });
        }
        if (path === "/v1/agents/sessions" && request.method === "POST") {
          const session = {
            id: `session_${calls.length}`,
            metadata: body.metadata,
            status: "idle",
            usage: null,
          };
          sessions.set(session.id, session);
          if (holdSession) {
            const held = holdSession;
            holdSession = undefined;
            held.started();
            await held.released;
          }
          return Response.json(session);
        }
        if (path === "/v1/agents/sessions")
          return Response.json({
            data: [...sessions.values()],
            has_more: false,
          });
        if (
          cleanupSession &&
          path === `/v1/agents/sessions/${cleanupSession}/turns`
        )
          return Response.json({
            data: [
              {
                id: "cleanup-turn",
                session_id: cleanupSession,
                status: "completed",
                usage: null,
              },
            ],
            has_more: false,
          });
        if (
          path.endsWith("/turns") ||
          path.endsWith("/items") ||
          path.endsWith("/artifacts") ||
          path.endsWith("/traces")
        )
          return Response.json({ data: [], has_more: false });
        if (path.includes("/agents/sessions/")) {
          const id = path.split("/")[4]!;
          if (request.method === "DELETE") {
            sessions.delete(id);
            return Response.json({ id, deleted: true });
          }
          if (path.endsWith("/events")) return Response.json({});
          return Response.json(
            sessions.get(id) || { id, status: "idle", usage: null },
          );
        }
        throw new Error(`Unexpected fixture request ${request.method} ${path}`);
      },
    );
    try {
      await migrate(pool);
      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [store.owner, seal("sk-test-never-real", `${store.owner}:openai`)],
      );
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.com" }),
      );
      const token = {
        name: "GitHub test repo",
        value: `synthetic-target-token-${randomUUID()}`,
        hosts: ["api.github.com"],
      };
      await saveApiCredential(store, project.id, token);
      await saveApiCredential(store, project.id, {
        name: "Unselected",
        value: "must-not-be-delivered",
        hosts: ["api.stripe.com"],
      });
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          mode: "vanilla",
          apiCredentials: [token.name],
        }),
      );
      const run = await new Runner(store).startRun(agent.id);
      await store.update("run", run.id, { completedAt: undefined });
      // JSON null must mean unfinished, just like an absent completion timestamp.
      await store.query(
        "UPDATE lux_records SET data=jsonb_set(data,'{completedAt}','null'::jsonb) WHERE owner=$1 AND id=$2",
        [store.owner, run.id],
      );
      await assert.rejects(
        saveApiCredential(store, project.id, {
          ...token,
          value: "replacement",
        }),
        /Stop project runs/,
      );
      await Promise.all([
        dispatchVanilla(1, true, api),
        dispatchVanilla(1, true, api),
      ]);
      const running = await store.get("run", run.id);
      assert.equal(running.state, "running");
      const create = calls.filter(
        (c) => c.method === "POST" && c.path === "/v1/agents/sessions",
      );
      assert.equal(create.length, 1);
      assert.equal(vaults.size, 1);
      assert.deepEqual(create[0]!.body.vault_ids, [...vaults.keys()]);
      assert(!JSON.stringify(create[0]!.body).includes(token.value));
      assert(create[0]!.body.input.includes(apiCredentialVariable(token.name)));
      assert(create[0]!.body.input.includes("api.github.com"));
      assert(
        !JSON.stringify(create[0]!.body).includes("must-not-be-delivered"),
      );
      const credentials = calls.filter((c) => c.path.endsWith("/credentials"));
      assert.equal(credentials.length, 1);
      assert.deepEqual(credentials[0]!.body.auth, {
        type: "environment_variable",
        secret_name: apiCredentialVariable(token.name),
        secret_value: token.value,
        networking: { type: "limited", allowed_hosts: token.hosts },
      });
      assert.equal(create[0]!.body.environment.network.access, "enabled");
      assert(
        create[0]!.body.agent.tools.some(
          (tool: any) => tool.type === "mcp" && tool.transport.type === "stdio",
        ),
      );
      assert(!JSON.stringify(running).includes(token.value));
      await command(store, run.id, "stop");
      failDelete = true;
      // Cleanup reuse failures: an idle turn is fetched twice, secrets are
      // decrypted per consumer, or a cached result skips deletion on a retry.
      cleanupSession = running.sessionId;
      const beforeTurns = calls.filter((call) =>
        call.path.endsWith("/turns"),
      ).length;
      const query = PostgresStore.prototype.query;
      let secretReads = 0;
      const tracking = t.mock.method(
        PostgresStore.prototype,
        "query",
        function (this: PostgresStore, sql: string, values: unknown[] = []) {
          if (sql.includes("SELECT name,value FROM lux_secrets")) secretReads++;
          return query.call(this, sql, values);
        },
      );
      try {
        await dispatchVanilla(1, false, api);
        assert.equal(
          calls.filter((call) => call.path.endsWith("/turns")).length -
            beforeTurns,
          1,
        );
        assert.equal(secretReads, 1);
      } finally {
        tracking.mock.restore();
      }
      const pending = await store.get("run", run.id);
      assert(!evaluateRunCleanup(pending, null, [], []).cleanupComplete);
      assert.notEqual(pending.state, "stopped");
      await assert.rejects(
        saveApiCredential(store, project.id, {
          ...token,
          value: "replacement",
        }),
        /Stop project runs/,
      );
      failDelete = false;
      await dispatchVanilla(1, false, api);
      assert.equal((await store.get("run", run.id)).state, "stopped");
      assert.equal(vaults.size, 0);
      await saveApiCredential(store, project.id, {
        ...token,
        value: "replacement",
      });
      // A lost vault-create reply must be recovered and removed, never recreated.
      const uncertain = await new Runner(store).startRun(agent.id);
      loseCreateReply = true;
      const before = calls.filter(
        (c) => c.path === "/v1/vaults" && c.method === "POST",
      ).length;
      await dispatchVanilla(1, true, api);
      if (
        !["failed", "stopped", "blocked"].includes(
          (await store.get("run", uncertain.id)).state,
        )
      )
        await command(store, uncertain.id, "stop");
      await dispatchVanilla(1, false, api);
      await dispatchVanilla(1, false, api);
      assert.equal(vaults.size, 0);
      assert.equal(
        calls.filter((c) => c.path === "/v1/vaults" && c.method === "POST")
          .length,
        before + 1,
      );
      assert(
        ["failed", "stopped", "blocked"].includes(
          (await store.get("run", uncertain.id)).state,
        ),
      );
      // A denied credential upload must remove its parent vault without a session.
      const denied = await new Runner(store).startRun(agent.id);
      failCredential = true;
      failDelete = true;
      const sessionCount = calls.filter(
        (c) => c.path === "/v1/agents/sessions" && c.method === "POST",
      ).length;
      await dispatchVanilla(1, true, api);
      assert.equal((await store.get("run", denied.id)).state, "stopping");
      assert.equal(vaults.size, 1);
      failDelete = false;
      await dispatchVanilla(1, false, api);
      failCredential = false;
      assert.equal(vaults.size, 0);
      assert.equal(
        calls.filter(
          (c) => c.path === "/v1/agents/sessions" && c.method === "POST",
        ).length,
        sessionCount,
      );
      assert(
        ["failed", "stopped", "blocked"].includes(
          (await store.get("run", denied.id)).state,
        ),
      );
      // Stop can finish while an accepted credential upload is still returning.
      for (const action of ["stop", "pause"] as const) {
        const racing = await new Runner(store).startRun(agent.id);
        let release!: () => void, started!: () => void;
        const begun = new Promise<void>((resolve) => {
          started = resolve;
        });
        holdCredential = {
          started,
          released: new Promise<void>((resolve) => {
            release = resolve;
          }),
        };
        const starting = dispatchVanilla(1, true, api);
        await begun;
        await command(store, racing.id, action);
        const before = calls.filter(
          (c) => c.path === "/v1/agents/sessions" && c.method === "POST",
        ).length;
        if (action === "stop") await dispatchVanilla(1, false, api);
        release();
        await starting;
        holdCredential = undefined;
        await dispatchVanilla(1, false, api);
        assert.equal(
          calls.filter(
            (c) => c.path === "/v1/agents/sessions" && c.method === "POST",
          ).length,
          before,
        );
        assert.equal(vaults.size, 0);
        assert.equal(
          (await store.get("run", racing.id)).state,
          action === "stop" ? "stopped" : "paused",
        );
        if (action === "pause") {
          await command(store, racing.id, "resume");
          await dispatchVanilla(1, true, api);
          assert.equal((await store.get("run", racing.id)).state, "running");
          await command(store, racing.id, "stop");
          await dispatchVanilla(1, false, api);
        }
      }
      // An old deletion acknowledgement cannot erase a resumed attempt's vault.
      const resumed = await new Runner(store).startRun(agent.id);
      let releaseUpload!: () => void, uploadStarted!: () => void;
      let releaseDelete!: () => void, deleteStarted!: () => void;
      const uploading = new Promise<void>((resolve) => {
        uploadStarted = resolve;
      });
      const deletingOld = new Promise<void>((resolve) => {
        deleteStarted = resolve;
      });
      holdCredential = {
        started: uploadStarted,
        released: new Promise<void>((resolve) => {
          releaseUpload = resolve;
        }),
      };
      holdDelete = {
        started: deleteStarted,
        released: new Promise<void>((resolve) => {
          releaseDelete = resolve;
        }),
      };
      const preparing = dispatchVanilla(1, true, api);
      await uploading;
      await command(store, resumed.id, "pause");
      releaseUpload();
      holdCredential = undefined;
      await deletingOld;
      await dispatchVanilla(1, false, api);
      assert.equal((await store.get("run", resumed.id)).state, "paused");
      await command(store, resumed.id, "resume");
      await dispatchVanilla(1, true, api);
      const resumedVault = (await store.get("run", resumed.id)).apiVault;
      assert.equal(resumedVault?.state, "ready");
      releaseDelete();
      await preparing;
      assert.deepEqual(
        (await store.get("run", resumed.id)).apiVault,
        resumedVault,
      );
      await command(store, resumed.id, "stop");
      await dispatchVanilla(1, false, api);
      assert.equal(vaults.size, 0);
      // Stop may reconcile a session before its original create reply arrives.
      const late = await new Runner(store).startRun(agent.id);
      let releaseSession!: () => void, sessionStarted!: () => void;
      const creatingSession = new Promise<void>((resolve) => {
        sessionStarted = resolve;
      });
      holdSession = {
        started: sessionStarted,
        released: new Promise<void>((resolve) => {
          releaseSession = resolve;
        }),
      };
      const lateStart = dispatchVanilla(1, true, api);
      await creatingSession;
      await command(store, late.id, "stop");
      await dispatchVanilla(1, false, api);
      assert.equal((await store.get("run", late.id)).state, "stopped");
      // Allocate a fresh attempt as continueRun does, while the old reply waits.
      await store.update("run", late.id, {
        state: "queued",
        sessionAttempt: randomUUID(),
        sessionCreating: false,
        sessionId: undefined,
        explorerSessionId: undefined,
        completedAt: undefined,
        stopReason: undefined,
        error: undefined,
        nativeCleanupAttempts: 0,
        deadline: Date.now() + 60000,
        continuation: {
          number: 1,
          createdAt: new Date().toISOString(),
          actionLimit: 50,
          toolCallLimit: 200,
          minutes: 1,
          maxCostCents: 100,
        },
      });
      await dispatchVanilla(1, true, api);
      const fresh = await store.get("run", late.id);
      assert.equal(fresh.state, "running");
      releaseSession();
      await lateStart;
      assert.equal(
        (await store.get("run", late.id)).sessionId,
        fresh.sessionId,
      );
      assert.deepEqual(
        (await store.get("run", late.id)).apiVault,
        fresh.apiVault,
      );
      await command(store, late.id, "stop");
      await dispatchVanilla(1, false, api);
      assert.equal(sessions.size, 0);
      assert.equal(vaults.size, 0);
      const deleting = await new Runner(store).startRun(agent.id);
      await dispatchVanilla(1, true, api);
      await requestAccountDeletion(store);
      assert(
        (
          await modelTraceSecrets(store, await store.get("run", deleting.id))
        ).includes("replacement"),
      );
      failDelete = true;
      await dispatchVanilla(1, false, api);
      await eraseDeletedAccountKey(store);
      assert(
        (
          await store.query(
            "SELECT value FROM lux_openai_keys WHERE owner=$1",
            [store.owner],
          )
        ).rows[0].value,
      );
      failDelete = false;
      await dispatchVanilla(1, false, api);
      await eraseDeletedAccountKey(store);
      assert.equal(vaults.size, 0);
      assert.equal(
        (
          await store.query(
            "SELECT value FROM lux_openai_keys WHERE owner=$1",
            [store.owner],
          )
        ).rows[0].value,
        null,
      );
      assert.equal((await store.get("run", deleting.id)).state, "stopped");
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/vault-delivery.json",
        JSON.stringify(
          {
            passed: true,
            selectedOnly: true,
            privateSessionConfig: true,
            uncertainCreateRecovered: true,
            accountDeletionWaited: true,
            staleDeletionIgnored: true,
            staleSessionReplyIgnored: true,
            remainingVaults: vaults.size,
            calls: calls.map(({ method, path }) => ({ method, path })),
          },
          null,
          2,
        ),
      );
    } finally {
      bucket.closeAllConnections();
      await new Promise<void>((resolve) => bucket.close(() => resolve()));
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
