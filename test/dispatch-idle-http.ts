// The minute cron leaves the database asleep when nothing is due.
// Failures this drill checks:
// 1. An idle tick still opens a database connection, so compute never sleeps.
// 2. A customer write does not wake the next tick, so queued work waits hours.
// 3. Timed work (a schedule, retry, expiry, cleanup, cost check) is due before
//    the saved idle time, so it runs late.
// 4. Running work, or a tick that changed rows, is treated as idle.
// 5. The dispatcher's own writes wake it, so it never goes idle.
// 6. An audit stream with nothing to send writes every minute and blocks idling.
// 7. Unreadable storage skips the tick instead of running it.
// 8. Health reports the cron as stalled while it is correctly idle.
// 9. A private connector's liveness heartbeat, which changes nothing the
//    dispatcher acts on, wakes every tick; or a heartbeat that does change
//    something (new process, image, or a return from offline) does not.
// 10. Reading data wakes the dispatcher, because authentication and rate
//    limits record each request.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { digest } from "../src/secrets.ts";
import { evidenceSummary } from "../src/domain.ts";
import { WORKER_PROTOCOL } from "../src/worker-protocol.ts";

const objects = new Map<string, string>();
const storageCalls: { method: string; key: string }[] = [];
let storageDown = false;
const storage = createServer(async (req, res) => {
  const key = decodeURIComponent(new URL(req.url!, "http://s3").pathname)
    .split("/")
    .slice(2)
    .join("/");
  storageCalls.push({ method: req.method!, key });
  if (storageDown) return res.writeHead(503).end();
  if (req.method === "PUT") {
    let body = "";
    for await (const chunk of req) body += chunk;
    objects.set(key, body);
    return res.writeHead(200, { etag: '"fixture"' }).end();
  }
  if (req.method === "GET" && objects.has(key))
    return res
      .writeHead(200, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(objects.get(key)!),
      })
      .end(objects.get(key));
  res
    .writeHead(404, { "content-type": "application/xml" })
    .end(
      '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>Not found</Message></Error>',
    );
}).listen(0, "127.0.0.1");
await once(storage, "listening");
// Metronome accepts usage events whose body has "deliver-ok" and fails others.
const metronomeCalls: { ok: boolean }[] = [];
const metronome = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const ok = body.includes("deliver-ok");
  metronomeCalls.push({ ok });
  res.writeHead(ok ? 200 : 500, { "content-type": "application/json" });
  res.end(ok ? "{}" : '{"error":"fixture failure"}');
}).listen(0, "127.0.0.1");
await once(metronome, "listening");
const idleKey = "evidence/__operations__/dispatch-idle.json",
  markerKey = "evidence/__operations__/database-writes.json";

const app = await createHostedHTTPFixture({
  S3_BUCKET: "lux-idle",
  AWS_REGION: "us-east-1",
  AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${(storage.address() as { port: number }).port}`,
  AWS_ACCESS_KEY_ID: "fixture",
  AWS_SECRET_ACCESS_KEY: "fixture",
  AWS_EC2_METADATA_DISABLED: "true",
  METRONOME_API_TOKEN: "fixture-not-real",
  LUX_TEST_METRONOME_ORIGIN: `http://127.0.0.1:${(metronome.address() as { port: number }).port}`,
});
const database = (await app.pool.query("SELECT current_database() AS name"))
  .rows[0].name as string;
const receipt: Record<string, unknown>[] = [];
const cron = async () => {
  const started = new Date();
  const response = await fetch(app.origin + "/api/cron", {
    headers: { authorization: `Bearer ${app.cronSecret}` },
  });
  assert.equal(response.status, 200);
  return { started, body: await response.json() };
};
const markerPuts = () =>
  storageCalls.filter((call) => call.method === "PUT" && call.key === markerKey)
    .length;
const idle = () => {
  const saved = objects.get(idleKey);
  return saved
    ? (JSON.parse(saved) as { since: number; until: number })
    : undefined;
};
// A write within the clock allowance before a tick also wakes the next one.
// Production ticks are a minute apart; here, run one full tick after it.
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 2100));
  await cron();
};
// Forget the saved idle time, as if it had passed, so the next tick runs.
const expire = () => {
  objects.delete(idleKey);
};
// Backends of the app's database that did anything after a time. The check
// connects to another database, so it does not count itself.
async function databaseUseSince(time: Date) {
  const admin = new (await import("pg")).Pool({
    connectionString: process.env.LUX_TEST_DATABASE_URL,
    max: 1,
  });
  try {
    return (
      await admin.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1 AND (query_start>$2 OR backend_start>$2)",
        [database, time],
      )
    ).rows[0].n as number;
  } finally {
    await admin.end();
  }
}
async function step(
  name: string,
  work: () => Promise<Record<string, unknown> | void>,
) {
  const result = (await work()) || {};
  receipt.push({ step: name, passed: true, ...result });
}
const near = (actual: number | undefined, expected: Date, label: string) =>
  assert(
    actual !== undefined && Math.abs(actual - expected.getTime()) < 2000,
    `${label}: idle until ${actual && new Date(actual).toISOString()}, expected ${expected.toISOString()}`,
  );
const owner = `clerk:user_token_journey_${randomUUID()}`;
const ids: Record<string, string> = {};
try {
  await step("an empty system goes idle for the six-hour limit", async () => {
    const first = await cron();
    assert.equal(first.body.idle, undefined);
    assert.equal(first.body.quiet, true);
    const saved = idle();
    assert(saved, "A quiet tick saves an idle record.");
    near(saved.until, new Date(saved.since + 6 * 3600_000), "limit");
    assert(
      !storageCalls.some(
        (call) => call.method === "PUT" && call.key === markerKey,
      ),
      "The dispatcher's own writes must not wake it.",
    );
    return { until: new Date(saved.until).toISOString() };
  });

  await step("an idle tick does not touch the database", async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const tick = await cron();
    assert.equal(tick.body.idle, true);
    assert.equal(tick.body.health, "healthy");
    // Postgres updates activity times as statements start.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await databaseUseSince(tick.started), 0);
    return { databaseBackendsUsed: 0 };
  });

  await step("health stays current while the cron is idle", async () => {
    await app.pool.query(
      "UPDATE lux_reconciliation_health SET completed_at=now()-interval '20 minutes' WHERE id='dispatch'",
    );
    const response = await fetch(app.origin + "/api/operator/health", {
      headers: app.headers(),
    });
    assert.equal(response.status, 200);
    const health = await response.json();
    assert.equal(health.status, "healthy");
    assert(health.reconciliation.idleUntil);
    await app.pool.query(
      "UPDATE lux_reconciliation_health SET idle_until=now()-interval '4 minutes' WHERE id='dispatch'",
    );
    const stalled = await (
      await fetch(app.origin + "/api/operator/health", {
        headers: app.headers(),
      })
    ).json();
    assert.equal(stalled.status, "degraded");
    return { idleHealth: health.status, afterIdleTime: stalled.status };
  });

  await step("a customer write wakes the next tick", async () => {
    const token = `lux_${randomBytes(32).toString("base64url")}`;
    await app.pool.query(
      "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at) VALUES($1,$2,'Idle drill',$3,$4,now()+interval '1 hour')",
      [randomUUID(), owner, digest(token), ["read", "write"]],
    );
    // The health reads above and this direct setup insert leave it asleep.
    assert.equal((await cron()).body.idle, true);
    const created = await fetch(app.origin + "/api/v1/projects", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: JSON.stringify({ origin: "https://idle.example.test" }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    ids.project = (await created.json()).id;
    const marker = JSON.parse(objects.get(markerKey) || "null");
    assert(marker?.at > idle()!.since, "The write saves a later marker.");
    const woken = await cron();
    assert.equal(woken.body.idle, undefined, "The write wakes the tick.");
    await settle();
    assert.equal((await cron()).body.idle, true, "Then it sleeps again.");
  });

  await step("reading data leaves the dispatcher asleep", async () => {
    // A fresh token, so the first read also records when it was first used.
    const token = `lux_${randomBytes(32).toString("base64url")}`;
    await app.pool.query(
      "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at) VALUES($1,$2,'Idle reads',$3,$4,now()+interval '1 hour')",
      [randomUUID(), owner, digest(token), ["read"]],
    );
    const run = randomUUID(),
      evidence = randomUUID(),
      key = `evidence/${digest(owner)}/${run}/${evidence}.json`,
      image = Buffer.concat([
        Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"),
        randomBytes(64),
      ]);
    const saved = {
      id: evidence,
      runId: run,
      createdAt: new Date().toISOString(),
      contextId: randomUUID(),
      phase: "explore",
      kind: "browser",
      action: { action: "screenshot" },
      observation: {
        url: "https://idle.example.test/",
        screenshot: { mediaType: "image/png", data: image.toString("base64") },
      },
    };
    objects.set(key, JSON.stringify(saved));
    await app.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'evidence',$2,$3)",
      [
        owner,
        evidence,
        {
          ...evidenceSummary(saved as never),
          blob: { key, hash: digest(JSON.stringify(saved)) },
        },
      ],
    );
    assert.equal((await cron()).body.idle, true, "Setup leaves it asleep.");
    const puts = markerPuts();
    const reads: Record<string, number> = {};
    const read = async (path: string, headers: Record<string, string>) => {
      const response = await fetch(app.origin + path, { headers });
      assert.equal(response.status, 200, `${path}: ${await response.text()}`);
      reads[path] = (reads[path] || 0) + 1;
    };
    const bearer = { authorization: `Bearer ${token}` };
    for (let i = 0; i < 2; i++) {
      await read(`/api/v1/evidence/${evidence}/screenshot`, bearer);
      await read(`/api/v1/evidence/${evidence}`, bearer);
      await read("/api/v1/projects", bearer);
      await read("/api/state", app.headers());
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    const marked = markerPuts() - puts;
    const tick = await cron();
    assert.equal(marked, 0, "Reads save no write marker.");
    assert.equal(tick.body.idle, true, "Reads leave the next tick asleep.");
    await app.pool.query("DELETE FROM lux_records WHERE id=$1", [evidence]);
    return { reads, markerWrites: marked };
  });

  await step("a connector heartbeat wakes a tick only on change", async () => {
    await app.pool.query(
      "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Idle drill',$1) ON CONFLICT DO NOTHING",
      [owner],
    );
    const token = randomBytes(48).toString("base64url"),
      connector = randomUUID();
    await app.pool.query(
      "INSERT INTO lux_connectors(id,owner,name,origins,image,capacity,token_hash) VALUES($1,$2,'Idle drill',$3,'fixture-image',1,$4)",
      [connector, owner, ["https://idle.example.test"], digest(token)],
    );
    const beat = { installationId: randomUUID(), leaseId: randomUUID() };
    const heartbeat = async (changes: Record<string, string> = {}) => {
      const puts = markerPuts();
      const response = await fetch(app.origin + "/api/connector", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...beat,
          image: "fixture-image",
          protocol: WORKER_PROTOCOL,
          acceptWork: true,
          machines: [],
          ...changes,
        }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal((await response.json()).healthy, !changes.image);
      return markerPuts() - puts;
    };
    const wakes = async (changes?: Record<string, string>) => {
      const marked = await heartbeat(changes);
      const woken = (await cron()).body.idle === undefined;
      assert.equal(marked > 0, woken, "A marker and a full tick agree.");
      if (woken) await settle();
      assert.equal((await cron()).body.idle, true, "Then it sleeps again.");
      return woken;
    };
    assert.equal(await wakes(), true, "A new connector process wakes it.");
    const unchanged = [];
    for (let i = 0; i < 3; i++) unchanged.push(await wakes());
    assert.deepEqual(unchanged, [false, false, false], "Liveness only.");
    assert.equal(await wakes({ image: "other-image" }), true, "New image.");
    assert.equal(await wakes(), true, "The expected image again.");
    await app.pool.query(
      "UPDATE lux_connectors SET heartbeat_at=now()-interval '3 minutes' WHERE id=$1",
      [connector],
    );
    assert.equal(await wakes(), true, "An offline connector returns.");
    beat.leaseId = randomUUID();
    await app.pool.query(
      "UPDATE lux_connectors SET heartbeat_at=now()-interval '3 minutes' WHERE id=$1",
      [connector],
    );
    assert.equal(await wakes(), true, "A new process takes the lease.");
    await app.pool.query("DELETE FROM lux_connectors WHERE id=$1", [connector]);
    return { unchangedHeartbeatsThatWoke: unchanged.filter(Boolean).length };
  });

  // Each timed source alone must set the idle time to its own deadline.
  const deadline = () => new Date(Date.now() + 3600_000);
  const timed: [string, (at: Date) => Promise<void>, () => Promise<void>][] = [
    [
      "a scheduled agent",
      async (at) => {
        ids.agent = randomUUID();
        await app.pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'agent',$2,$3)",
          [owner, ids.agent, { intervalMinutes: 60, nextRunAt: at.getTime() }],
        );
      },
      () =>
        app.pool
          .query("DELETE FROM lux_records WHERE id=$1", [ids.agent])
          .then(() => {}),
    ],
    [
      "a test that expires",
      async (at) => {
        ids.test = randomUUID();
        await app.pool.query(
          "INSERT INTO lux_tests(id,owner,project_id,name,expires_at) VALUES($1,$2,$3,'Idle drill',$4)",
          [ids.test, owner, ids.project, at],
        );
      },
      () =>
        app.pool
          .query("DELETE FROM lux_tests WHERE id=$1", [ids.test])
          .then(() => {}),
    ],
    [
      "a webhook retry",
      async (at) => {
        ids.webhook = randomUUID();
        await app.pool.query(
          "INSERT INTO lux_webhooks(id,owner,kind,target_box) VALUES($1,$2,'automation','fixture')",
          [ids.webhook, owner],
        );
        await app.pool.query(
          "INSERT INTO lux_webhook_deliveries(id,owner,webhook_id,status,attempts,next_attempt_at,event_type,event_key,event_payload) VALUES($1,$2,$3,'pending',1,$4,'run.failed',$5,$6)",
          [
            randomUUID(),
            owner,
            ids.webhook,
            at,
            randomUUID(),
            { run: { id: randomUUID() } },
          ],
        );
      },
      () =>
        app.pool
          .query("DELETE FROM lux_webhook_deliveries WHERE webhook_id=$1", [
            ids.webhook,
          ])
          .then(() =>
            app.pool.query("DELETE FROM lux_webhooks WHERE id=$1", [
              ids.webhook,
            ]),
          )
          .then(() => {}),
    ],
    [
      "evidence that expires",
      async (at) => {
        ids.run = randomUUID();
        await app.pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
          [
            owner,
            ids.run,
            {
              state: "completed",
              completedAt: new Date(
                at.getTime() - 30 * 86400_000,
              ).toISOString(),
              createdAt: new Date(at.getTime() - 30 * 86400_000).toISOString(),
            },
          ],
        );
      },
      () =>
        app.pool
          .query("DELETE FROM lux_records WHERE id=$1", [ids.run])
          .then(() => {}),
    ],
  ];
  for (const [name, seed, remove] of timed)
    await step(`${name} sets the idle time and runs when due`, async () => {
      const at = deadline();
      await seed(at);
      expire();
      const tick = await cron();
      assert.equal(tick.body.quiet, true, name);
      near(idle()?.until, at, name);
      // The time arrives: the tick runs and does the work instead of sleeping.
      await remove();
      await seed(new Date(Date.now() - 1000));
      const passed = { ...idle()!, until: Date.now() - 1 };
      objects.set(idleKey, JSON.stringify({ version: 1, ...passed }));
      const due = await cron();
      assert.equal(due.body.idle, undefined, name);
      assert.equal(due.body.quiet, false, `${name} is worked on once due`);
      assert.equal(idle()?.until, passed.until, `${name} keeps the tick awake`);
      await remove();
      return { deadline: at.toISOString() };
    });

  await step("running work keeps every tick awake", async () => {
    const run = randomUUID();
    await app.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
      [
        owner,
        run,
        {
          state: "paused",
          execution: "openai_hosted",
          createdAt: new Date().toISOString(),
        },
      ],
    );
    expire();
    const tick = await cron();
    assert.equal(tick.body.idle, undefined);
    assert.equal(idle(), undefined, "A busy tick saves no idle record.");
    await app.pool.query("DELETE FROM lux_records WHERE id=$1", [run]);
  });

  await step("cost checks repeat only after a change", async () => {
    await app.pool.query(
      "INSERT INTO lux_cost_alerts(owner,threshold_cents,checked_at) VALUES($1,100,now()-interval '1 minute')",
      [owner],
    );
    // Rows changed after this check, so it is due five minutes after it.
    await app.pool.query(
      "UPDATE lux_reconciliation_health SET changed_at=now() WHERE id='dispatch'",
    );
    const checked = (
      await app.pool.query(
        "SELECT checked_at FROM lux_cost_alerts WHERE owner=$1",
        [owner],
      )
    ).rows[0].checked_at as Date;
    expire();
    assert.equal((await cron()).body.quiet, true);
    near(idle()?.until, new Date(checked.getTime() + 5 * 60000), "cost check");
    // A check after the last change has nothing new to find.
    await app.pool.query(
      "UPDATE lux_cost_alerts SET checked_at=now() WHERE owner=$1",
      [owner],
    );
    expire();
    assert.equal((await cron()).body.quiet, true);
    const saved = idle()!;
    near(saved.until, new Date(saved.since + 6 * 3600_000), "no change");
    await app.pool.query("DELETE FROM lux_cost_alerts WHERE owner=$1", [owner]);
  });

  await step("an audit stream with nothing new does not write", async () => {
    await app.pool.query(
      "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Idle drill',$1) ON CONFLICT DO NOTHING",
      [owner],
    );
    await app.pool.query(
      "INSERT INTO lux_workspace_audit_streams(owner,url_box,secret_box,revision,next_attempt_at) VALUES($1,'fixture','fixture',gen_random_uuid(),now()-interval '1 minute')",
      [owner],
    );
    expire();
    const tick = await cron();
    assert.equal(tick.body.quiet, true);
    assert(idle(), "An empty stream lets the cron sleep.");
    await app.pool.query(
      "DELETE FROM lux_workspace_audit_streams WHERE owner=$1",
      [owner],
    );
  });

  await step("a failing usage event backs off and then stops", async () => {
    await app.pool.query(
      "INSERT INTO lux_prepaid_accounts(owner) VALUES($1) ON CONFLICT DO NOTHING",
      [owner],
    );
    const insert = async (note: string, age: string) => {
      const id = randomUUID();
      await app.pool.query(
        `INSERT INTO lux_metronome_usage_events(transaction_id,owner,run_id,session_id,event,created_at)
         VALUES($1,$2,gen_random_uuid(),$5,$3,now()-$4::interval)`,
        [
          id,
          owner,
          { transaction_id: id, properties: { note } },
          age,
          `usage:${id}`,
        ],
      );
      return id;
    };
    const event = (id: string) =>
      app.pool
        .query(
          "SELECT * FROM lux_metronome_usage_events WHERE transaction_id=$1",
          [id],
        )
        .then((result) => result.rows[0]);
    // The failing event is older, so it is read first.
    const failing = await insert("deliver-fail", "1 minute");
    const valid = await insert("deliver-ok", "0 seconds");
    expire();
    await cron();
    assert(
      (await event(valid)).delivered_at,
      "A failure blocks a later event.",
    );
    assert.equal((await event(failing)).delivered_at, null);
    assert.equal(metronomeCalls.length, 2);
    // Ticks before the retry time do not send it again.
    await settle();
    await cron();
    assert.equal(metronomeCalls.length, 2, "A failed event is resent at once.");
    // The retry fails again, and the cron sleeps until the longer wait ends.
    await app.pool.query(
      "UPDATE lux_metronome_usage_events SET next_attempt_at=now()-interval '1 second' WHERE transaction_id=$1",
      [failing],
    );
    expire();
    await cron();
    const sent = metronomeCalls.length;
    assert.equal(sent, 3);
    await settle();
    assert.equal((await cron()).body.idle, true, "A failed event spins.");
    const retry = (await event(failing)).next_attempt_at as Date;
    assert(retry.getTime() > Date.now() + 240_000, "The retry waits longer.");
    near(idle()?.until, retry, "usage retry");
    assert.equal(metronomeCalls.length, sent, "Idle ticks call Metronome.");
    // The last allowed attempt fails, so delivery stops.
    await app.pool.query(
      "UPDATE lux_metronome_usage_events SET attempts=4,next_attempt_at=now()-interval '1 second' WHERE transaction_id=$1",
      [failing],
    );
    expire();
    await cron();
    const stopped = await event(failing);
    assert.equal(stopped.status, "failed");
    assert.equal(stopped.attempts, 5);
    assert.match(stopped.last_error, /500/);
    await settle();
    assert.equal((await cron()).body.idle, true);
    const saved = idle()!;
    near(saved.until, new Date(saved.since + 6 * 3600_000), "failed event");
    assert.equal(metronomeCalls.length, sent + 1);
    // Operators see the failed delivery.
    const health = await (
      await fetch(app.origin + "/api/operator/health", {
        headers: app.headers(),
      })
    ).json();
    const backlog = health.backlogs.find(
      (item: { stage: string }) => item.stage === "usage_delivery",
    );
    assert.equal(backlog?.overdue, 1);
    assert.equal(backlog.samples[0].id, failing);
    await app.pool.query(
      "DELETE FROM lux_metronome_usage_events WHERE owner=$1",
      [owner],
    );
    return {
      metronomeCalls: metronomeCalls.length,
      retryAt: retry.toISOString(),
      failedAfterAttempts: stopped.attempts,
    };
  });

  await step(
    "a deleted account with blocked cleanup lets the cron sleep",
    async () => {
      // A resource whose cleanup never completes blocks erasing this account.
      const blocked = `clerk:user_token_journey_${randomUUID()}`;
      await app.pool.query(
        "INSERT INTO lux_openai_keys(owner,value,deleted_at) VALUES($1,'sealed',now())",
        [blocked],
      );
      await app.pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'resource',$2,$3)",
        [blocked, randomUUID(), { state: "deleting" }],
      );
      const updated = async () =>
        (
          await app.pool.query(
            "SELECT updated_at FROM lux_openai_keys WHERE owner=$1",
            [blocked],
          )
        ).rows[0].updated_at.getTime() as number;
      const before = await updated();
      expire();
      await cron();
      await settle();
      assert.equal((await cron()).body.idle, true, "Blocked cleanup spins.");
      assert.equal(await updated(), before, "Each tick rewrites the account.");
      // An account with nothing left open is still erased.
      const erasable = `clerk:user_token_journey_${randomUUID()}`;
      await app.pool.query(
        "INSERT INTO lux_openai_keys(owner,value,deleted_at) VALUES($1,'sealed',now())",
        [erasable],
      );
      expire();
      await cron();
      const erased = await app.pool.query(
        "SELECT value FROM lux_openai_keys WHERE owner=$1",
        [erasable],
      );
      assert.equal(erased.rows[0].value, null, "The account is not erased.");
      await settle();
      assert.equal((await cron()).body.idle, true);
      await app.pool.query("DELETE FROM lux_records WHERE owner=$1", [blocked]);
      await app.pool.query("DELETE FROM lux_openai_keys WHERE owner=ANY($1)", [
        [blocked, erasable],
      ]);
    },
  );

  await step("unreadable storage runs a full tick", async () => {
    storageDown = true;
    const tick = await cron();
    storageDown = false;
    assert.equal(tick.body.idle, undefined);
    assert.equal(tick.body.health, "healthy");
  });

  await mkdir("test-results/dispatch-idle", { recursive: true });
  await writeFile(
    "test-results/dispatch-idle/http.json",
    JSON.stringify(
      {
        passed: true,
        command: "node test/dispatch-idle-http.ts (hosted suite)",
        scope:
          "Production Next HTTP, cron authentication, PostgreSQL, and an S3 transport fixture",
        steps: receipt,
        storageRequests: storageCalls.length,
      },
      null,
      2,
    ),
  );
} finally {
  await app.close();
  storage.close();
  metronome.close();
}
