// E2E failures: credential scope is bypassed; keys leak or cross accounts;
// a provider run still requires an OpenAI key; active cleanup loses its key;
// API model selection differs from the web/chat shared schema.
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { Pool } from "pg";
import { mkdir, writeFile } from "node:fs/promises";
import { database, PostgresStore } from "../src/postgres.ts";
import { migrate } from "../scripts/migrate.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { missingServices } from "../src/hosted-runs.ts";
import { reconcileVanillaRun } from "../src/vanilla.ts";
import { projectSchema } from "../src/domain.ts";
import { accountProvider } from "../src/account-openai.ts";
import { GoogleAgentsAPI } from "../src/google-provider.ts";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";
export async function providerAccountAcceptance(
  provider: "anthropic" | "google",
  t: TestContext,
) {
  const root = process.env.LUX_TEST_DATABASE_URL!;
  assert.match(new URL(root).pathname, /^\/lux_test_[a-z0-9_]+$/);
  const admin = new Pool({ connectionString: root });
  const schema = "providers_" + randomUUID().replaceAll("-", "");
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(root);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const previous = { ...process.env };
  process.env.DATABASE_URL = url.toString();
  for (const name of missingServices()) process.env[name] = "fixture";
  Object.assign(process.env, {
    APP_ORIGIN: "https://lux.test",
    LUX_RUNTIME: "hosted",
    LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  });
  delete process.env.OPENAI_API_KEY;
  const pool = database();
  const store = new PostgresStore("clerk:user_provider_" + randomUUID(), pool);
  const requests: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input, init);
      assert.equal(
        new URL(req.url).hostname,
        provider === "google"
          ? "generativelanguage.googleapis.com"
          : "api.anthropic.com",
      );
      requests.push(req.url);
      return req.url.includes("/models/")
        ? Response.json({
            id:
              provider === "google" ? "gemini-4-hydrogen" : "claude-sonnet-5-5",
          })
        : Response.json({ data: [], next_page: null });
    },
  );
  const api = (
    method: string,
    path: string,
    body?: unknown,
    owner = store.owner,
    scopes = ["read", "write", "credentials", "run", "cleanup"],
  ) =>
    hostedAPI(
      new Request("https://lux.test/api/v1" + path, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      owner,
      { id: "fixture", owner, scopes },
    );
  try {
    await migrate(pool);
    await assert.rejects(
      api(
        "PUT",
        `/account/provider-keys/${provider}`,
        { apiKey: "synthetic-anthropic-key" },
        store.owner,
        ["write"],
      ),
      /permit/,
    );
    const saved = await (
      await api("PUT", `/account/provider-keys/${provider}`, {
        apiKey: "synthetic-anthropic-key",
      })
    ).json();
    assert(saved.configured && saved.validated);
    assert(!JSON.stringify(saved).includes("synthetic-anthropic-key"));
    const encrypted = (
      await store.query("SELECT value FROM lux_provider_keys WHERE owner=$1", [
        store.owner,
      ])
    ).rows[0].value;
    assert(!encrypted.includes("synthetic-anthropic-key"));
    assert.equal(
      (
        await (
          await api(
            "GET",
            `/account/provider-keys/${provider}`,
            undefined,
            "clerk:user_other",
          )
        ).json()
      ).configured,
      false,
    );
    const project = await store.insert(
      "project",
      projectSchema.parse({ origin: "https://example.com" }),
    );
    const response = await api("POST", "/agents", {
      projectId: project.id,
      model: provider === "google" ? "gemini-4-hydrogen" : "claude-sonnet-5-5",
      maxCostCents: 50,
      maxMinutes: 1,
    });
    assert.equal(response.status, 201);
    const agent = await response.json();
    const started = await api("POST", `/agents/${agent.id}/runs`, {
      paymentMethod: "customer_key",
    });
    assert.equal(started.status, 201);
    const run = await started.json();
    assert.equal(
      run.model,
      provider === "google" ? "gemini-4-hydrogen" : "claude-sonnet-5-5",
    );
    assert.equal(
      run.billing.modelPrice.inputMicrosPerMillion,
      provider === "google" ? 1500000 : 2000000,
    );
    assert(
      (await accountProvider(store, false, run)) instanceof
        (provider === "google" ? GoogleAgentsAPI : AnthropicAgentsAPI),
    );
    await assert.rejects(
      api("DELETE", `/account/provider-keys/${provider}`),
      /Stop.*runs/,
    );
    await api("POST", `/runs/${run.id}/control`, { command: "stop" });
    await reconcileVanillaRun(store, run.id);
    assert.equal((await store.get("run", run.id)).state, "stopped");
    await api("DELETE", `/account/provider-keys/${provider}`);
    assert.equal(
      (await (await api("GET", `/account/provider-keys/${provider}`)).json())
        .configured,
      false,
    );
    await mkdir("test-results/provider-accounts", { recursive: true });
    await writeFile(
      `test-results/provider-accounts/${provider}-receipt.json`,
      JSON.stringify(
        {
          passed: true,
          syntheticProvider: true,
          runId: run.id,
          providerRequests: requests,
          isolatedAccount: true,
          encryptedKeys: true,
          noOpenAIKey: true,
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
}
