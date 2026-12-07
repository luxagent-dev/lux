// Real REST handlers + PostgreSQL, synthetic provider HTTP. Failure cases:
// first saves blocked by unrelated work; cross-provider lockouts; same-key
// revalidation blocked; replacement loses live/cleanup credentials; historical
// prepaid runs lock a customer key; orphan cleanup silently loses credentials;
// retired/closed work never releases the key; failures overwrite the old key;
// tokens without credential scope or another account change a key.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { Pool } from "pg";
import { mkdir, writeFile } from "node:fs/promises";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { customerRequest } from "../src/customer-requests.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { unseal } from "../src/secrets.ts";

const providers = ["openai", "anthropic", "google"] as const;
const models = {
  openai: "gpt-6-luna",
  anthropic: "claude-sonnet-5-5",
  google: "gemini-4-hydrogen",
};
test(
  "provider keys change only when their saved credential is free",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const root = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(root).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: root });
    const schema = "key_lifecycle_" + randomUUID().replaceAll("-", "");
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(root);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const pool = new Pool({ connectionString: url.href });
    const previous = { ...process.env };
    Object.assign(process.env, {
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      APP_ORIGIN: "https://lux.test",
    });
    let rejected = false;
    let modelLookups = 0;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: any, init?: RequestInit) => {
        const request = new Request(input, init);
        assert(
          [
            "api.openai.com",
            "api.anthropic.com",
            "generativelanguage.googleapis.com",
          ].includes(new URL(request.url).hostname),
        );
        if (new URL(request.url).pathname.includes("/models/")) modelLookups++;
        if (rejected)
          return Response.json(
            {
              error: {
                message: "secret-must-not-leak",
                type: "authentication_error",
              },
            },
            { status: 401 },
          );
        return request.url.includes("/models/")
          ? Response.json({ id: "fixture" })
          : Response.json({ data: [], next_page: null });
      },
    );
    const receipts: unknown[] = [];
    try {
      await migrate(pool);
      for (const provider of providers) {
        const owner = "clerk:key_" + randomUUID();
        const store = new PostgresStore(owner, pool);
        const path =
          provider === "openai"
            ? "/account/openai-key"
            : `/account/provider-keys/${provider}`;
        const original = "sk-synthetic-original-" + provider;
        const replacement = "sk-synthetic-replacement-" + provider;
        const api = async (
          method: string,
          key?: string,
          scopes = ["credentials"],
        ) => {
          const access = { id: "synthetic", owner, scopes };
          const req = new Request("https://lux.test/api/v1" + path, {
            method,
            headers: { "content-type": "application/json" },
            ...(key ? { body: JSON.stringify({ apiKey: key }) } : {}),
          });
          try {
            return await customerRequest(
              req,
              access,
              (q) => hostedAPI(q, owner, access, store),
              store,
            );
          } catch (e) {
            return failure(e);
          }
        };
        const addRun = async (
          model: string | undefined,
          state = "running",
          mode = "customer_key",
        ) => {
          const id = randomUUID();
          await store.query(
            "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
            [
              owner,
              id,
              JSON.stringify({
                id,
                model,
                state,
                billing: { mode },
                snapshot: { agent: { model } },
              }),
            ],
          );
          return id;
        };
        const clear = async () => {
          for (const table of [
            "lux_jobs",
            "lux_sessions",
            "lux_provider_resources",
            "lux_records",
          ])
            await store.query(`DELETE FROM ${table} WHERE owner=$1`, [owner]);
        };
        const saved = async () => {
          const row =
            provider === "openai"
              ? (
                  await store.query(
                    "SELECT value FROM lux_openai_keys WHERE owner=$1",
                    [owner],
                  )
                ).rows[0]
              : (
                  await store.query(
                    "SELECT value FROM lux_provider_keys WHERE owner=$1 AND provider=$2",
                    [owner, provider],
                  )
                ).rows[0];
          return row?.value ? unseal(row.value, `${owner}:${provider}`) : null;
        };
        // First key and no-op deletion recover missing credentials even with work.
        await addRun(models[provider]);
        assert.equal((await api("DELETE")).status, 200);
        assert.equal(
          (await api("PUT", original)).status,
          200,
          provider + " first save",
        );
        assert.equal(
          modelLookups,
          0,
          "saving a key must not require a particular model",
        );
        assert.equal(
          (await api("PUT", original)).status,
          200,
          provider + " revalidate",
        );
        assert.equal((await api("PUT", replacement)).status, 409);
        assert.equal((await api("DELETE")).status, 409);
        assert.equal(await saved(), original);
        await clear();
        // Active runs and outstanding cleanup from either other provider do not block.
        for (const other of providers.filter((p) => p !== provider)) {
          const id = await addRun(models[other]);
          await store.query(
            "INSERT INTO lux_sessions(owner,run_id,session_id) VALUES($1,$2,$3)",
            [owner, id, randomUUID()],
          );
          await store.query(
            "INSERT INTO lux_provider_resources(owner,run_id,attempt_id,kind,resource_id) VALUES($1,$2,'fixture','browser',$3)",
            [owner, id, randomUUID()],
          );
          assert.equal(
            (await api("PUT", replacement)).status,
            200,
            provider + " while " + other + " runs",
          );
          assert.equal((await api("DELETE")).status, 200);
          await api("PUT", original);
          await clear();
        }
        for (const kind of ["session", "job", "resource", "legacy"] as const) {
          const id = await addRun(
            kind === "legacy" ? undefined : models[provider],
            "stopped",
          );
          if (kind === "session" || kind === "legacy")
            await store.query(
              "INSERT INTO lux_sessions(owner,run_id,session_id) VALUES($1,$2,$3)",
              [owner, id, randomUUID()],
            );
          if (kind === "job")
            await store.query(
              "INSERT INTO lux_jobs(owner,run_id,attempt_id,token_hash,token_box,expires_at,state) VALUES($1,$2,$3,'fixture','fixture',now(),'blocked')",
              [owner, id, randomUUID()],
            );
          if (kind === "resource")
            await store.query(
              "INSERT INTO lux_provider_resources(owner,run_id,attempt_id,kind,resource_id) VALUES($1,$2,'fixture','browser',$3)",
              [owner, id, randomUUID()],
            );
          const blocked = kind !== "legacy" || provider === "openai";
          assert.equal(
            (await api("PUT", replacement)).status,
            blocked ? 409 : 200,
            provider + " " + kind,
          );
          if (!blocked) await api("PUT", original);
          await clear();
        }
        for (const state of [
          "queued",
          "running",
          "verifying",
          "pausing",
          "paused",
          "stopping",
          "cleaning",
          "blocked",
        ]) {
          await addRun(models[provider], state);
          assert.equal(
            (await api("DELETE")).status,
            409,
            provider + " " + state,
          );
          await clear();
        }
        const foreignOwner = "clerk:foreign_" + randomUUID();
        await store.query(
          "INSERT INTO lux_sessions(owner,run_id,session_id) VALUES($1,$2,$3)",
          [foreignOwner, randomUUID(), randomUUID()],
        );
        assert.equal(
          (await api("PUT", replacement)).status,
          200,
          "Other accounts never block this account",
        );
        await api("PUT", original);
        const tool =
          provider === "openai"
            ? "lux_put_account_openai_key"
            : `lux_put_account_provider_keys_${provider}`;
        const mcp = await callCustomerTool(
          tool,
          { body: { apiKey: original } },
          { id: "synthetic", owner, scopes: ["credentials"] },
          undefined,
          (request, _owner, access) => hostedAPI(request, owner, access, store),
        );
        assert(!mcp.isError, JSON.stringify(mcp));
        // Admission and key replacement share the account lock.
        let releaseAdmission!: () => void;
        let admitted!: () => void;
        const held = new Promise<void>((resolve) => {
          releaseAdmission = resolve;
        });
        const entered = new Promise<void>((resolve) => {
          admitted = resolve;
        });
        const admission = store.transaction(async () => {
          admitted();
          await held;
          await addRun(models[provider]);
        });
        await entered;
        const rotation = api("PUT", replacement);
        releaseAdmission();
        await admission;
        assert.equal(
          (await rotation).status,
          409,
          "A run admitted first retains its key",
        );
        await clear();
        // Orphan cleanup cannot be attributed safely, so preserve an existing key.
        await store.query(
          "INSERT INTO lux_sessions(owner,run_id,session_id) VALUES($1,$2,$3)",
          [owner, randomUUID(), randomUUID()],
        );
        assert.equal((await api("DELETE")).status, 409);
        assert.equal((await api("PUT", original)).status, 200);
        await clear();
        const finished = await addRun(models[provider], "completed");
        await store.query(
          "INSERT INTO lux_sessions(owner,run_id,session_id,closed) VALUES($1,$2,$3,true)",
          [owner, finished, randomUUID()],
        );
        assert.equal((await api("PUT", replacement)).status, 200);
        await clear();
        if (provider === "openai") {
          const funded = await addRun(models.openai, "running", "prepaid");
          await store.query(
            "INSERT INTO lux_sessions(owner,run_id,session_id) VALUES($1,$2,$3)",
            [owner, funded, randomUUID()],
          );
          assert.equal(
            (await api("DELETE")).status,
            200,
            "prepaid uses platform key",
          );
          await api("PUT", replacement);
          await clear();
        }
        rejected = true;
        const failed = await api("PUT", original);
        assert.equal(failed.status, 422);
        assert(
          !JSON.stringify(await failed.json()).includes("secret-must-not-leak"),
        );
        assert.equal(await saved(), replacement);
        rejected = false;
        assert.equal((await api("PUT", original, ["write"])).status, 403);
        assert.equal(await saved(), replacement);
        assert.equal((await api("DELETE")).status, 200);
        assert.equal((await api("DELETE")).status, 200);
        receipts.push({
          provider,
          firstSave: true,
          sameKeyRevalidation: true,
          otherProvidersUnblocked: true,
          ownCleanupProtected: true,
          orphanProtected: true,
          validationFailurePreservesKey: true,
        });
      }
      await mkdir("test-results/provider-key-lifecycle", { recursive: true });
      await writeFile(
        "test-results/provider-key-lifecycle/receipt.json",
        JSON.stringify(
          {
            passed: true,
            command:
              "LUX_TEST_DATABASE_URL=<disposable> node --test test/provider-key-lifecycle.test.ts",
            paidCalls: 0,
            receipts,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
      for (const key of Object.keys(process.env))
        if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
    }
  },
);
