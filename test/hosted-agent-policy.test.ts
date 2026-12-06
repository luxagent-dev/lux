// Failures: hosted Lux saves an agent whose access restrictions the hosted
// sandbox cannot enforce (create, update, patch or copy); preflight reports such
// an agent ready; a manual start records a run that fails instantly; a schedule
// keeps admitting failing runs or skips them silently; a saved invalid agent can
// no longer be read or repaired; valid hosted agents stop saving.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { failure, hostedAPI } from "../src/hosted-api.ts";
import { enqueueScheduled } from "../src/hosted-runs.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

const restricted = {
  task: "Find one bug while signed in.",
  requireCleanup: true,
  rules: [{ path: "/*", methods: ["GET", "HEAD", "OPTIONS"] }],
};

test(
  "hosted Lux refuses agents the hosted sandbox cannot enforce",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const schema = "hosted_policy_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: url.href });
    await admin.query("CREATE SCHEMA " + schema);
    url.searchParams.set("options", "-c search_path=" + schema);
    const pool = new Pool({ connectionString: url.href });
    const store = new PostgresStore("hosted-policy:test", pool);
    // Synthetic hosted configuration so run admission reaches the agent checks.
    const saved = new Map<string, string | undefined>();
    for (const [name, value] of Object.entries({
      APP_ORIGIN: "https://lux.test",
      DATABASE_URL: url.href,
      LUX_CSRF_SECRET: "synthetic-policy-secret",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "test",
      CLERK_SECRET_KEY: "test",
      CLERK_WEBHOOK_SIGNING_SECRET: "test",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      CRON_SECRET: "test",
      S3_BUCKET: "test",
      AWS_REGION: "us-east-1",
    })) {
      saved.set(name, process.env[name]);
      process.env[name] = value;
    }
    const receipt: { step: string; status: number; detail: unknown }[] = [];
    const call = async (method: string, path: string, body?: unknown) => {
      // The route layer turns thrown request errors into responses.
      const response = await hostedAPI(
        new Request(`https://lux.test/api/v1${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            "idempotency-key": randomUUID(),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        store.owner,
        {
          id: "test",
          owner: store.owner,
          scopes: ["read", "write", "run"],
        },
        store,
      ).catch(failure);
      const detail = await response.json().catch(() => null);
      receipt.push({
        step: `${method} ${path}`,
        status: response.status,
        detail,
      });
      return { status: response.status, detail };
    };
    const message = (detail: unknown) => JSON.stringify(detail);
    try {
      await migrate(pool);
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://policy.invalid" }),
      );

      // New saves: refused with the settings to change.
      const created = await call("POST", "/agents", {
        ...restricted,
        projectId: project.id,
      });
      assert.equal(created.status, 400);
      assert.match(message(created.detail), /custom path rules/);
      assert.match(message(created.detail), /required cleanup/);
      assert.match(message(created.detail), /local worker/);
      const strict = await call("POST", "/agents", {
        projectId: project.id,
        strictBrowserScope: true,
      });
      assert.equal(strict.status, 400);
      assert.match(message(strict.detail), /strict browser scope/);
      assert.equal((await store.list("agent")).length, 0);

      // A default-scope hosted agent still saves, but cannot be edited or
      // copied into an unenforceable one.
      const valid = await call("POST", "/agents", {
        projectId: project.id,
        task: "Find one bug.",
      });
      assert.equal(valid.status, 201);
      const validId = (valid.detail as { id: string }).id;
      const patched = await call("PATCH", `/agents/${validId}`, {
        requireCleanup: true,
      });
      assert.equal(patched.status, 400);
      const copied = await call("POST", `/agents/${validId}/copy`, {
        rules: restricted.rules,
      });
      assert.equal(copied.status, 400);
      assert.equal((await store.list("agent")).length, 1);
      assert.equal((await store.get("agent", validId)).requireCleanup, false);

      // An agent saved before this rule: readable, not ready, never started,
      // and its schedule turns off with the reason.
      const legacy = await store.insert("agent", {
        ...agentSchema.parse({
          ...restricted,
          projectId: project.id,
          cronExpression: "0 5 * * *",
          scheduleTimeZone: "America/New_York",
        }),
        nextRunAt: Date.now() - 1000,
      });
      assert.equal((await call("GET", `/agents/${legacy.id}`)).status, 200);
      const preflight = await call(
        "POST",
        `/agents/${legacy.id}/preflight`,
        {},
      );
      assert.equal(preflight.status, 200);
      const checks = preflight.detail as {
        ready: boolean;
        checks: { label: string; status: string; detail: string }[];
      };
      assert.equal(checks.ready, false);
      const access = checks.checks.find(
        (check) => check.label === "Access restrictions",
      );
      assert.equal(access?.status, "fail");
      assert.match(access!.detail, /required cleanup/);
      const started = await call("POST", `/agents/${legacy.id}/runs`, {});
      assert.equal(started.status, 409);
      assert.match(message(started.detail), /hosted sandbox/);
      await enqueueScheduled(store, legacy.id);
      const stopped = await store.get("agent", legacy.id);
      assert.equal(stopped.cronExpression, undefined);
      assert.equal(stopped.nextRunAt, undefined);
      assert.match(stopped.scheduleDisabledReason || "", /hosted sandbox/);
      assert.equal((await store.list("run")).length, 0);

      // Renaming alone keeps it invalid; clearing the restrictions repairs it.
      assert.equal(
        (await call("PATCH", `/agents/${legacy.id}`, { name: "Renamed" }))
          .status,
        400,
      );
      const repaired = await call("PATCH", `/agents/${legacy.id}`, {
        rules: [],
        requireCleanup: false,
      });
      assert.equal(repaired.status, 200);
      const ready = await call("POST", `/agents/${legacy.id}/preflight`, {});
      assert.equal(
        (ready.detail as { checks: { label: string }[] }).checks.some(
          (check) => check.label === "Access restrictions",
        ),
        false,
      );
    } finally {
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/hosted-agent-policy.json",
        JSON.stringify(
          { command: "node --test test/hosted-agent-policy.test.ts", receipt },
          null,
          2,
        ),
      );
      for (const [name, value] of saved)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
