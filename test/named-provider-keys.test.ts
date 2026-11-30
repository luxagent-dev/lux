import { invalidateProviderKey } from "../src/provider-key-storage.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
// Real REST + PostgreSQL admission. Failures: wrong payer after defaults change;
// missing/wrong-provider keys silently fall back; cleanup loses pinned credentials;
// legacy runs switch keys; tenants/scopes leak keys; rejected saves erase secrets.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import {
  accountProvider,
  eraseDeletedAccountKey,
} from "../src/account-openai.ts";
import { missingServices } from "../src/hosted-runs.ts";
import { projectSchema } from "../src/domain.ts";

test(
  "named provider keys pin the chosen payer through admission and cleanup",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const root = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(root).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: root });
    const schema = "named_keys_" + randomUUID().replaceAll("-", "");
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(root);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const pool = new Pool({ connectionString: url.href });
    const previous = { ...process.env };
    for (const name of missingServices()) process.env[name] = "fixture";
    Object.assign(process.env, {
      APP_ORIGIN: "https://lux.test",
      LUX_RUNTIME: "hosted",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    t.mock.method(
      globalThis,
      "fetch",
      async (input: any, init?: RequestInit) => {
        const req = new Request(input, init);
        assert(
          [
            "api.openai.com",
            "api.anthropic.com",
            "generativelanguage.googleapis.com",
          ].includes(new URL(req.url).hostname),
        );
        return Response.json(
          req.url.includes("/models/")
            ? { id: "fixture" }
            : { data: [], next_page: null },
        );
      },
    );
    const receipts = [];
    try {
      await migrate(pool);
      for (const [provider, model] of [
        ["openai", "gpt-6-luna"],
        ["anthropic", "claude-sonnet-5-5"],
        ["google", "gemini-4-hydrogen"],
      ]) {
        const owner = "clerk:named_" + randomUUID(),
          store = new PostgresStore(owner, pool);
        const api = async (
          method: string,
          path: string,
          body?: unknown,
          scopes = ["read", "write", "run", "credentials", "cleanup"],
          who = owner,
        ) => {
          const access = { id: "fixture", owner: who, scopes };
          return hostedAPI(
            new Request("https://lux.test/api/v1" + path, {
              method,
              headers: { "content-type": "application/json" },
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            }),
            who,
            access,
            who === owner ? store : new PostgresStore(who, pool),
          );
        };
        const legacyPath =
          provider === "openai"
            ? "/account/openai-key"
            : `/account/provider-keys/${provider}`;
        await api("PUT", legacyPath, { apiKey: "sk-legacy-original" });
        let catalog = await (await api("GET", "/account/provider-keys")).json();
        assert(
          catalog.keys.some(
            (k: any) =>
              k.provider === provider && k.id === "default" && k.isDefault,
          ),
        );
        await assert.rejects(
          () =>
            api(
              "PUT",
              "/account/provider-keys",
              {
                provider,
                id: "acme",
                name: "Acme production",
                apiKey: "sk-acme-original",
              },
              ["write"],
            ),
          /permit/,
        );
        for (const id of ["acme", "personal"])
          await api("PUT", "/account/provider-keys", {
            provider,
            id,
            name: id === "acme" ? "Acme production" : "Personal",
            apiKey: `sk-${id}-original`,
          });
        await assert.rejects(
          () =>
            api("PUT", "/account/provider-keys", {
              provider,
              id: "acme",
              name: "Duplicate",
              apiKey: "sk-new-account",
              createOnly: true,
            }),
          (error: any) => error.status === 409 && /alias/.test(error.message),
        );
        if (provider === "openai")
          await assert.rejects(
            () =>
              api("PUT", "/account/provider-keys", {
                provider,
                id: "acme",
                name: "Mistaken update",
                apiKey: "not-a-project-key",
              }),
            (error: any) =>
              error.status === 422 && /project key/.test(error.message),
          );
        for (const [tool, body] of [
          [
            "lux_put_account_provider_keys",
            {
              provider,
              id: "mcp",
              name: "MCP account",
              apiKey: "sk-mcp-original",
            },
          ],
          ["lux_delete_account_provider_keys", { provider, id: "mcp" }],
        ] as const) {
          const result = await callCustomerTool(
            tool,
            { body },
            { id: "fixture", owner, scopes: ["credentials"] },
            undefined,
            (request, _owner, access) =>
              hostedAPI(request, owner, access, store),
          );
          assert(!result.isError, JSON.stringify(result));
        }
        catalog = await (await api("GET", "/account/provider-keys")).json();
        assert(!JSON.stringify(catalog).includes("sk-acme-original"));
        assert.equal(
          (
            await (
              await api(
                "GET",
                "/account/provider-keys",
                undefined,
                ["read"],
                "clerk:other",
              )
            ).json()
          ).keys.length,
          0,
        );
        const project = await store.insert(
          "project",
          projectSchema.parse({ origin: "https://example.com" }),
        );
        const create = async (key?: string | null) =>
          (
            await api("POST", "/agents", {
              projectId: project.id,
              model,
              providerKeyId: key,
              maxMinutes: 1,
              maxCostCents: 50,
            })
          ).json();
        await assert.rejects(
          () => create("missing"),
          /key.*unavailable|key.*not found/i,
        );
        const agent = await create();
        await api("PUT", "/account/provider-key-default", {
          provider,
          id: "acme",
        });
        const run = await (
          await api("POST", `/agents/${agent.id}/runs`, {})
        ).json();
        assert.equal(run.providerKeyId, "acme");
        assert.equal(run.providerKeyRevision, 1);
        assert.equal(run.providerKeyName, "Acme production");
        assert.equal(
          (await accountProvider(store, false, run)).apiKey,
          "sk-acme-original",
        );
        await api("PUT", "/account/provider-key-default", {
          provider,
          id: "personal",
        });
        assert.equal(
          (await accountProvider(store, false, run)).apiKey,
          "sk-acme-original",
        );
        await assert.rejects(
          () =>
            api("DELETE", "/account/provider-keys", { provider, id: "acme" }),
          /Stop.*runs/,
        );
        await api("PUT", "/account/provider-keys", {
          provider,
          id: "personal",
          name: "Personal renamed",
          apiKey: "sk-personal-replacement",
        });
        await api("PUT", "/account/provider-keys", {
          provider,
          id: "acme",
          name: "Acme renamed",
        });
        await store.update("run", run.id, {
          state: "stopped",
          completedAt: new Date().toISOString(),
        });
        await store.query(
          "INSERT INTO lux_sessions(session_id,run_id,owner,phase) VALUES($1,$2,$3,'explore')",
          [randomUUID(), run.id, owner],
        );
        await assert.rejects(
          () =>
            api("DELETE", "/account/provider-keys", { provider, id: "acme" }),
          /Stop.*runs/,
        );
        assert.equal(
          (await accountProvider(store, true, run)).apiKey,
          "sk-acme-original",
        );
        await store.query(
          "UPDATE lux_sessions SET closed=true WHERE owner=$1",
          [owner],
        );
        await api("DELETE", "/account/provider-keys", { provider, id: "acme" });
        const explicit = await create("personal");
        const overridden = await (
          await api("POST", `/agents/${explicit.id}/runs`, {
            providerKeyId: "default",
          })
        ).json();
        assert.equal(overridden.providerKeyId, "default");
        assert.equal(
          (await store.get("agent", explicit.id)).providerKeyId,
          "personal",
        );
        assert.equal(
          (
            await accountProvider(store, true, {
              ...overridden,
              providerKeyId: undefined,
            })
          ).apiKey,
          "sk-legacy-original",
        );
        const preflight = await (
          await api("POST", `/agents/${explicit.id}/preflight`, {
            providerKeyId: "missing",
          })
        ).json();
        assert(
          preflight.checks.some(
            (c: any) => c.status === "fail" && /key/i.test(c.detail),
          ),
        );
        await store.update("run", overridden.id, {
          state: "stopped",
          completedAt: new Date().toISOString(),
        });
        const reviewed = await (
          await api("POST", `/agents/${explicit.id}/preflight`, {
            providerKeyId: "default",
          })
        ).json();
        await api("PUT", "/account/provider-keys", {
          provider,
          id: "default",
          name: "Original renamed",
          apiKey: "sk-legacy-replaced",
        });
        await assert.rejects(
          () =>
            api("POST", `/agents/${explicit.id}/runs`, {
              providerKeyId: "default",
              providerKeyRevision: reviewed.billingAccount.revision,
            }),
          /key changed/i,
        );
        await assert.rejects(
          () => accountProvider(store, false, overridden),
          /key changed|key was replaced/i,
        );
        await invalidateProviderKey(
          store,
          provider as "openai" | "anthropic" | "google",
          "default",
          overridden.providerKeyRevision,
        );
        const afterLateFailure = await (
          await api("GET", "/account/provider-keys")
        ).json();
        assert(
          afterLateFailure.keys.find(
            (key: any) => key.provider === provider && key.id === "default",
          ).validated,
          "a late failure must not invalidate a replacement key",
        );
        receipts.push({
          provider,
          defaultResolved: true,
          runPinned: true,
          overrideIsTemporary: true,
          legacyPreserved: true,
          cleanupProtected: true,
          tenantAndScopeIsolation: true,
        });
      }
      const deleted = new PostgresStore(
        "clerk:deleted_named_" + randomUUID(),
        pool,
      );
      await deleted.query(
        "INSERT INTO lux_saved_provider_keys(owner,provider,id,name,value,validated) VALUES($1,'openai','acme','Acme','encrypted-fixture',true)",
        [deleted.owner],
      );
      await deleted.query(
        "INSERT INTO lux_openai_keys(owner,deleted_at) VALUES($1,now())",
        [deleted.owner],
      );
      await eraseDeletedAccountKey(deleted);
      assert.equal(
        (
          await deleted.query(
            "SELECT 1 FROM lux_saved_provider_keys WHERE owner=$1",
            [deleted.owner],
          )
        ).rowCount,
        0,
      );
      await mkdir("test-results/named-provider-keys", { recursive: true });
      await writeFile(
        "test-results/named-provider-keys/receipt.json",
        JSON.stringify(
          {
            passed: true,
            command:
              "LUX_TEST_DATABASE_URL=<disposable> node --test test/named-provider-keys.test.ts",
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
      for (const name of Object.keys(process.env))
        if (!(name in previous)) delete process.env[name];
      Object.assign(process.env, previous);
    }
  },
);
