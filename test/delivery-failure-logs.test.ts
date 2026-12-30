// Real PostgreSQL and the real delivery functions. No external calls.
// Failure modes: Lux gives up on an alert and only the customer's settings page
// knows; each retry writes a line, so one broken endpoint floods the logs; the
// line holds the alert's text or the secret address it was sent to; an expired
// Linear connection says "reconnect" and hides that Linear itself was down.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { DELIVERY_ATTEMPTS } from "../src/delivery-retry.ts";
import { UserError } from "../src/domain.ts";
import { accessToken } from "../src/linear.ts";
import {
  deliverPendingWebhooks,
  saveWebhook,
} from "../src/outgoing-webhook.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";

test(
  "an alert Lux gives up on is logged once, with the cause",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `delivery_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      APP_ORIGIN: "https://lux.example.test",
      LINEAR_CLIENT_ID: "synthetic",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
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
    // Other work, such as saving the write marker, may log at any time.
    const alerts = () =>
      lines.filter((line) => line.message === "Alert could not be delivered");
    const store = new PostgresStore(`clerk:user_${randomUUID()}`);
    const secretPath = `private-${randomUUID()}`;
    await saveWebhook(store, {
      kind: "automation",
      url: `https://hooks.example.com/${secretPath}`,
      secret: randomBytes(32).toString("hex"),
    });
    const { rows } = await store.query(
      "SELECT id FROM lux_webhooks WHERE owner=$1",
      [store.owner],
    );
    const runId = randomUUID();
    const deliver = async (attempts: number, answer: () => Promise<never>) => {
      await store.query(
        `INSERT INTO lux_webhook_deliveries
          (id,owner,webhook_id,status,attempts,next_attempt_at,event_type,event_key,event_payload)
         VALUES($1,$2,$3,'pending',$4,now(),'run.failed',$5,$6)`,
        [
          randomUUID(),
          store.owner,
          rows[0].id,
          attempts,
          randomUUID(),
          { summary: "private summary", run: { id: runId } },
        ],
      );
      await deliverPendingWebhooks(1, Date.now() + 40000, answer);
      await store.query("DELETE FROM lux_webhook_deliveries WHERE owner=$1", [
        store.owner,
      ]);
    };
    const refused = async () => {
      throw Object.assign(new Error("connect ECONNREFUSED 203.0.113.9:443"), {
        code: "ECONNREFUSED",
      });
    };
    await deliver(0, refused);
    // Lux will try this alert again.
    assert.deepEqual(alerts(), []);
    await deliver(DELIVERY_ATTEMPTS - 1, refused);
    assert.equal(alerts().length, 1, JSON.stringify(lines));
    const alert = alerts()[0]!;
    assert.equal(alert.level, "warn");
    assert.equal(alert.owner, store.owner);
    assert.equal(alert.runId, runId);
    assert.match(JSON.stringify(alert), /automation/);
    assert.match(JSON.stringify(alert), /ECONNREFUSED/);
    for (const hidden of [secretPath, "private summary"])
      assert(!JSON.stringify(lines).includes(hidden));

    await store.query(
      "INSERT INTO lux_linear_connections(owner,workspace_id,workspace_name,access_box,refresh_box,expires_at) VALUES($1,'w','Workspace',$2,$3,now()-interval '1 hour')",
      [
        store.owner,
        seal("old", `${store.owner}:linear:access`),
        seal("refresh", `${store.owner}:linear:refresh`),
      ],
    );
    const outage = new TypeError("fetch failed");
    const refresh = t.mock.method(globalThis, "fetch", async () => {
      throw outage;
    });
    await assert.rejects(accessToken(store), (error: Error) => {
      assert(error instanceof UserError);
      assert.equal(error.status, 502);
      assert.equal(error.message, "Linear is unavailable. Try again.");
      assert.equal(error.cause, outage);
      return true;
    });
    refresh.mock.mockImplementation(
      async () => new Response(null, { status: 401 }),
    );
    await assert.rejects(accessToken(store), (error: Error) => {
      assert(error instanceof UserError);
      assert.equal(error.status, 409);
      assert.equal(error.message, "Reconnect Linear in Settings.");
      return true;
    });

    await mkdir("test-results/delivery-failure-logs", { recursive: true });
    await writeFile(
      "test-results/delivery-failure-logs/receipt.json",
      JSON.stringify({ passed: true, lines }, null, 2),
    );
  },
);
