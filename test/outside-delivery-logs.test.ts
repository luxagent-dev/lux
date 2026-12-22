// Real PostgreSQL and the real delivery functions. Nothing leaves this machine.
// Failure modes: Lux cannot reach a company's audit receiver, the usage billing
// service, the outside uptime monitor, or the site someone is about to test,
// and the logs say only "failed", or nothing; the line does not name the
// account; the line repeats a private address or token.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { reportOperationalHeartbeat } from "../src/monitoring.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { preflight } from "../src/preflight.ts";
import { deliverPrepaidUsage } from "../src/prepaid.ts";
import { seal } from "../src/secrets.ts";
import { deliverAuditStreams } from "../src/workspace-audit.ts";

test(
  "a delivery that fails outside Lux logs why, for which account",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `outside_${randomUUID().replaceAll("-", "")}`;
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

    const secret = `private-${randomUUID()}`;

    const company = new PostgresStore(`org_${randomUUID()}`);
    await pool.query(
      "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Acme','user_1')",
      [company.owner],
    );
    await pool.query(
      "INSERT INTO lux_workspace_audit(owner,actor,action,outcome) VALUES($1,'user_1','project.create','succeeded')",
      [company.owner],
    );
    await pool.query(
      "INSERT INTO lux_workspace_audit_streams(owner,url_box,secret_box,revision) VALUES($1,$2,$3,$4)",
      [
        company.owner,
        seal(`https://127.0.0.1/${secret}`, `${company.owner}:audit:url`),
        seal(secret, `${company.owner}:audit:secret`),
        randomUUID(),
      ],
    );
    await deliverAuditStreams();
    const audit = logged("Audit history could not be delivered");
    assert.equal(audit.owner, company.owner);
    assert.match(JSON.stringify(audit.error), /Private network addresses/);

    const store = new PostgresStore(`clerk:user_${randomUUID()}`);
    const transaction = randomUUID();
    await pool.query("INSERT INTO lux_prepaid_accounts(owner) VALUES($1)", [
      store.owner,
    ]);
    await pool.query(
      "INSERT INTO lux_metronome_usage_events(transaction_id,owner,run_id,session_id,event) VALUES($1,$2,$3,'session','{}')",
      [transaction, store.owner, randomUUID()],
    );
    process.env.METRONOME_API_TOKEN = secret;
    t.after(() => delete process.env.METRONOME_API_TOKEN);
    const fetching = t.mock.method(globalThis, "fetch", async () => {
      throw new TypeError("fetch failed", {
        cause: new Error("connect ETIMEDOUT"),
      });
    });
    await deliverPrepaidUsage(store);
    const billing = logged("Metronome usage delivery needs another attempt.");
    assert.match(JSON.stringify(billing), /ETIMEDOUT/);
    assert.match(JSON.stringify(billing), new RegExp(transaction));

    const report = {
      status: "healthy" as const,
      reconciliation: {
        lastStartedAt: null,
        lastCompletedAt: null,
        failures: 0,
      },
      backlogs: [],
    };
    const monitor = { success: `https://monitor.example.test/${secret}` };
    assert.equal(await reportOperationalHeartbeat(report, monitor), "failed");
    assert.match(
      JSON.stringify(logged("The outside monitor could not be reached")),
      /ETIMEDOUT/,
    );
    lines.length = 0;
    fetching.mock.mockImplementation(
      async () => new Response("", { status: 404 }),
    );
    assert.equal(await reportOperationalHeartbeat(report, monitor), "failed");
    assert.match(
      JSON.stringify(logged("The outside monitor could not be reached")),
      /404/,
    );
    fetching.mock.restore();

    const project = await store.insert(
      "project",
      projectSchema.parse({ origin: "https://127.0.0.1" }),
    );
    const agent = await store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, mode: "vanilla" }),
    );
    const { checks } = await preflight(store, agent.id, async () => true);
    assert.equal(
      checks.find((check) => check.label === "Target access")?.status,
      "warning",
    );
    const target = logged("A launch check could not reach the target");
    assert.equal(target.level, "warn");
    assert.match(JSON.stringify(target.error), /Private network addresses/);
    assert(!JSON.stringify([audit, billing, ...lines]).includes(secret));

    await mkdir("test-results/outside-delivery-logs", { recursive: true });
    await writeFile(
      "test-results/outside-delivery-logs/receipt.json",
      JSON.stringify({ passed: true, audit, billing, target }, null, 2),
    );
  },
);
