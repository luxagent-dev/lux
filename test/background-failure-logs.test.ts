// Real PostgreSQL and the real dispatch functions. No external calls.
// Failure modes: Lux gives up on an automatic fix or check and nothing says
// why; the log line does not say whose run it was; a refusal the account can
// fix, such as a missing key, is logged as a Lux fault; preparing API tokens
// fails and the log either hides the provider's answer or repeats the token.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { APIError } from "openai";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { agentSchema, projectSchema, type Run } from "../src/domain.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import type { AgentsAPI } from "../src/provider.ts";
import { enqueueAutomaticRepairs } from "../src/repair-dispatch.ts";
import { repairSettingsSchema } from "../src/repair-plan.ts";
import { prepareRunVault } from "../src/run-vault.ts";
import { enqueueAutomaticVerification } from "../src/verification-dispatch.ts";
import { verificationSettingsSchema } from "../src/verification-settings.ts";

test(
  "background work that cannot start logs why, for which run",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `background_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      LUX_CSRF_SECRET: randomBytes(32).toString("hex"),
      CRON_SECRET: randomBytes(32).toString("hex"),
      CLERK_SECRET_KEY: "synthetic",
      CLERK_WEBHOOK_SIGNING_SECRET: "synthetic",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_synthetic",
      APP_ORIGIN: "https://lux.example.test",
      S3_BUCKET: "fixture",
      AWS_REGION: "us-east-1",
    });
    const pool = database();
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    await migrate(pool);

    const lines: Record<string, unknown>[] = [];
    for (const method of ["warn", "error"] as const)
      t.mock.method(console, method, (line: string) => {
        lines.push(JSON.parse(line) as Record<string, unknown>);
      });
    const logged = (message: string) => {
      const found = lines.filter((line) => line.message === message);
      assert.equal(found.length, 1, `${message}: ${JSON.stringify(lines)}`);
      return found[0]!;
    };

    const store = new PostgresStore(`clerk:user_${randomUUID()}`);
    const enabledAt = new Date(Date.now() - 60000).toISOString();
    const project = await store.insert("project", {
      ...projectSchema.parse({ origin: "https://example.test" }),
      repairSettings: repairSettingsSchema.parse({
        enabled: true,
        repository: "acme/shop",
      }),
      repairEnabledAt: enabledAt,
      verificationSettings: verificationSettingsSchema.parse({ enabled: true }),
      verificationEnabledAt: enabledAt,
    });
    const agent = await store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, mode: "vanilla" }),
    );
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
      surface: "/",
      expected: "Loads",
      actual: "Error",
      steps: "Open",
      basis: "Public page",
      evidenceIds: [randomUUID()],
      status: "confirmed",
      fingerprint: randomUUID(),
    });

    // The account has no provider key, so neither can start.
    assert.equal(await enqueueAutomaticVerification(store), 0);
    assert.equal(await enqueueAutomaticRepairs(store), 0);
    const refusals = [
      logged("Automatic check could not start"),
      logged("Automatic fix could not start"),
    ];
    for (const line of refusals) {
      assert.equal(line.level, "warn");
      assert.equal(line.owner, store.owner);
      assert.equal(line.runId, run.id);
      assert.match(JSON.stringify(line.error), /"message":"[^"]{10,}/);
    }

    const secret = `private-${randomUUID()}`;
    const api = {
      vaultCreate: async () => {
        throw new APIError(
          429,
          { message: `echo ${secret}` },
          `echo ${secret}`,
          new Headers(),
        );
      },
    } as unknown as AgentsAPI;
    const pending: Run = await store.update("run", run.id, {
      sessionAttempt: randomUUID(),
      apiVault: { operationId: randomUUID(), state: "creating" },
    });
    await assert.rejects(
      prepareRunVault(store, pending, api),
      /could not prepare the selected API tokens/,
    );
    const vault = logged("API tokens could not be prepared");
    assert.equal(vault.runId, run.id);
    assert.match(JSON.stringify(vault), /429/);
    assert(!JSON.stringify(lines).includes(secret));

    await mkdir("test-results/background-failure-logs", { recursive: true });
    await writeFile(
      "test-results/background-failure-logs/receipt.json",
      JSON.stringify({ passed: true, lines }, null, 2),
    );
  },
);
