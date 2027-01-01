// Failures: one slow receiver holds up every other customer's alerts; a receiver
// gets two alerts at once, or out of order; an alert is sent twice or lost; an
// email passes the daily limit; more are sent than allowed; one starts after the
// deadline; a refusal stops the others; the count of sent alerts is wrong.
import test from "node:test";
import assert from "node:assert/strict";
import { pageFixture, person } from "./page-fixture.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import {
  deliverPendingWebhooks,
  queueScheduleCompletion,
  saveWebhook,
} from "../src/outgoing-webhook.ts";
import { PostgresStore } from "../src/postgres.ts";
import { waitUntil, workTogether } from "./work-together.ts";

test(
  "alerts go to several receivers together",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    t.mock.method(console, "error", () => {});
    t.mock.method(console, "warn", () => {});
    const busy = new Map<string, number>();
    const sends = workTogether();
    let mostEach = 0;
    const sent: { host: string; body: string }[] = [];
    let refused = "",
      slow = "";
    const send = (async (url: string, options: { body: string }) => {
      const { host } = new URL(url);
      busy.set(host, (busy.get(host) ?? 0) + 1);
      mostEach = Math.max(mostEach, busy.get(host)!);
      await sends.work(
        () => host === slow && waitUntil(() => sent.length === 3),
      );
      busy.set(host, busy.get(host)! - 1);
      sent.push({ host, body: String(options.body) });
      return {
        status: host === refused ? 500 : 200,
        headers: {},
        bytes: Buffer.alloc(0),
      };
    }) as unknown as Parameters<typeof deliverPendingWebhooks>[2];
    const customer = async (name: string, email?: string) => {
      const store = new PostgresStore(person(), f.pool);
      await saveWebhook(
        store,
        email
          ? { kind: "email" }
          : {
              kind: "automation",
              url: `https://${name}.example.com/lux`,
              secret: "synthetic-signing-secret",
            },
        email,
      );
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://shop.example.com" }),
      );
      return {
        owner: store.owner,
        host: `${name}.example.com`,
        alert: async (text: string) =>
          queueScheduleCompletion(
            store,
            await store.insert(
              "agent",
              agentSchema.parse({
                projectId: project.id,
                name: text,
                notificationEvents: ["schedule.completed"],
              }),
            ),
          ),
      };
    };
    const soon = () => Date.now() + 20000;
    try {
      const all: Awaited<ReturnType<typeof customer>>[] = [];
      for (const name of ["a", "b", "c", "d"]) all.push(await customer(name));
      for (const one of all) await one.alert("First");
      assert.equal(await deliverPendingWebhooks(3, Date.now() + 500, send), 0);
      assert.equal(sent.length, 0);
      refused = all[1]!.host;
      sends.expect(3);
      assert.equal(await deliverPendingWebhooks(3, soon(), send), 2);
      assert.equal(sent.length, 3);
      assert.equal(sends.most, 3);
      assert.equal(await deliverPendingWebhooks(3, soon(), send), 1);
      assert.equal(sent.length, 4);
      assert.equal(new Set(sent.map(({ host }) => host)).size, 4);

      // Alerts for one receiver stay in order, one at a time.
      refused = "";
      sent.length = 0;
      mostEach = 0;
      sends.expect(2);
      const texts = ["One", "Two", "Three", "Four"];
      for (const text of texts) await all[0]!.alert(text);
      await all[2]!.alert("Other");
      assert.equal(await deliverPendingWebhooks(10, soon(), send), 5);
      assert.equal(mostEach, 1);
      assert.equal(sends.most, 2);
      const order = sent
        .filter(({ host }) => host === all[0]!.host)
        .map(({ body }) => texts.find((text) => body.includes(text)));
      assert.deepEqual(order, texts);

      // Two dispatchers at once don't send the same alert.
      sent.length = 0;
      slow = all[3]!.host;
      for (const one of all) await one.alert("Last");
      const counts = await Promise.all([
        deliverPendingWebhooks(4, soon(), send),
        deliverPendingWebhooks(4, soon(), send),
      ]);
      assert.equal(counts[0] + counts[1], 4);
      assert.equal(sent.length, 4);
      // The slow receiver's alert is the last to end, not the last to start.
      assert.equal(sent.at(-1)!.host, slow);

      // Emails share a daily limit, so two never pass it together.
      Object.assign(process.env, {
        RESEND_API_KEY: "synthetic",
        LUX_EMAIL_FROM: "alerts@lux.test",
      });
      slow = "";
      sent.length = 0;
      mostEach = 0;
      const mail = await customer("mail", "maya@lux.test");
      await mail.alert("Sent");
      await f.pool.query(
        `INSERT INTO lux_webhook_deliveries
         SELECT (jsonb_populate_record(d,jsonb_build_object('id',gen_random_uuid(),'event_id',gen_random_uuid(),
           'event_key',gen_random_uuid(),'status','delivered','delivered_at',now()))).*
         FROM lux_webhook_deliveries d,generate_series(1,49) WHERE d.owner=$1`,
        [mail.owner],
      );
      await mail.alert("Refused");
      assert.equal(await deliverPendingWebhooks(5, soon(), send), 1);
      assert.equal(sent.length, 1);
      assert.equal(mostEach, 1);
    } finally {
      await f.close();
    }
  },
);
