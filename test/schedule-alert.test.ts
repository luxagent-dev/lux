// Failures this catches, listed before the code was written: a schedule alert
// with a reason that is not listed, to any destination; such a reason saved in
// the alert; a waiting alert that skips the list; a listed reason lost; a
// reason missing in Lux.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { performanceDatabase } from "./performance-database.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import {
  deliverPendingWebhooks,
  queueScheduleCompletion,
  saveWebhook,
} from "../src/outgoing-webhook.ts";
import { PostgresStore } from "../src/postgres.ts";

test("a schedule alert sends only a listed reason", async () => {
  const database = await performanceDatabase();
  Object.assign(process.env, {
    DATABASE_URL: database.url,
    APP_ORIGIN: "https://lux.test",
    LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  });
  const store = new PostgresStore(`clerk:user_${randomUUID()}`, database.pool);
  try {
    for (const input of [
      {
        kind: "automation",
        url: "https://hooks.example.com/lux",
        secret: "synthetic-signing-secret",
      },
      {
        kind: "slack",
        url: "https://hooks.slack.com/services/T000/B000/synthetic",
      },
      {
        kind: "discord",
        url: "https://discord.com/api/webhooks/123456789012345678/synthetic",
      },
    ])
      await saveWebhook(store, input);
    const project = await store.insert(
      "project",
      projectSchema.parse({ origin: "https://shop.example.com" }),
    );
    const agent = await store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        name: "Nightly",
        notificationEvents: ["schedule.completed"],
      }),
    );
    const hidden = "A reason added later";
    const early =
      "Schedule completed: Nightly. Testing stopped early. The reason is in Lux.";
    for (const [reason, saved, sent] of [
      [hidden, undefined, early],
      [hidden, `Schedule completed: Nightly. ${hidden}`, early],
      [
        "Schedule end reached.",
        undefined,
        "Schedule completed: Nightly. Schedule end reached.",
      ],
    ] as const) {
      const updated = await store.update("agent", agent.id, {
        scheduleDisabledReason: reason,
      });
      await queueScheduleCompletion(store, updated);
      const waiting = await store.query(
        "SELECT event_payload->>'summary' AS summary FROM lux_webhook_deliveries WHERE owner=$1 AND status='pending'",
        [store.owner],
      );
      assert.deepEqual(
        waiting.rows.map((row) => row.summary),
        [sent, sent, sent],
      );
      if (saved)
        await store.query(
          `UPDATE lux_webhook_deliveries SET event_payload=jsonb_set(event_payload,'{summary}',to_jsonb($2::text))
           WHERE owner=$1 AND status='pending'`,
          [store.owner, saved],
        );
      const bodies: string[] = [];
      const delivered = await deliverPendingWebhooks(
        5,
        Date.now() + 20000,
        async (_url, options) => {
          bodies.push(String(options.body));
          return { status: 200, headers: {}, bytes: Buffer.alloc(0) } as never;
        },
      );
      assert.equal(delivered, 3);
      for (const body of bodies) {
        assert(body.includes(sent), body);
        assert(!body.includes(hidden), body);
      }
      assert.equal(
        (await store.get("agent", agent.id)).scheduleDisabledReason,
        reason,
      );
    }
  } finally {
    await database.close();
  }
});
