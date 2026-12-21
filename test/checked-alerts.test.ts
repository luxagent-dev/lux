// Alerts wait for a project's automatic second check. Real PostgreSQL, queue
// and delivery loop; only the outgoing request and the check's result are
// synthetic.
//
// due alert, second check           | effect
// possible, queued or running       | wait 5 minutes, no attempt used
// reproduced the bug                | send as confirmed
// did not reproduce the bug         | drop, never send
// impossible, inconclusive, 3 hours | send as suspected to agents that ask
// checks off, or bug came back      | unchanged: send at once
//
// Failures: an unchecked report reaches a confirmed-only agent; a reproduced
// bug never alerts it; an alert is sent twice or lost when no check can run; a
// wait uses up delivery attempts; projects without checks change behavior.
import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore, database } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Finding, Run } from "../src/domain.ts";
import {
  deliverPendingWebhooks,
  saveWebhook,
} from "../src/outgoing-webhook.ts";
import { newProjectVerification } from "../src/verification-settings.ts";

test(
  "alerts wait for the second check and report what it found",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const previous = {
      APP_ORIGIN: process.env.APP_ORIGIN,
      DATABASE_URL: process.env.DATABASE_URL,
      LUX_ENCRYPTION_KEY: process.env.LUX_ENCRYPTION_KEY,
    };
    process.env.APP_ORIGIN = "https://lux.test";
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url });
    const schema = `checked_alerts_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    const pool = new Pool({ connectionString: isolated.toString() });
    try {
      await migrate(pool);
      const store = new PostgresStore(`clerk:alerts_${randomUUID()}`, pool);
      await saveWebhook(store, {
        kind: "automation",
        url: "https://hooks.example.com/lux",
        secret: randomBytes(24).toString("base64url"),
      });

      // One agent and one finished run that reported one suspected bug.
      const report = async (
        options: {
          events?: ("finding.confirmed" | "finding.suspected")[];
          checks?: boolean;
          state?: Run["state"];
          reservedCents?: number;
        } = {},
      ) => {
        const project = await store.insert("project", {
          ...projectSchema.parse({
            name: randomUUID(),
            origin: `https://${randomUUID()}.example.com`,
          }),
          ...(options.checks === false
            ? {}
            : {
                ...newProjectVerification(),
                verificationEnabledAt: "2026-01-01T00:00:00.000Z",
                verificationReservedCents: options.reservedCents ?? 0,
              }),
        });
        const agent = await store.insert(
          "agent",
          agentSchema.parse({
            projectId: project.id,
            notificationEvents: options.events ?? ["finding.confirmed"],
          }),
        );
        const run = (changes: Partial<Run>) =>
          store.insert("run", {
            agentId: agent.id,
            state: "completed",
            phase: "explore",
            snapshot: { agent, project },
            actions: 0,
            completedAt: new Date().toISOString(),
            ...changes,
          } as Parameters<typeof store.insert<"run">>[1]);
        const source = await run({ state: options.state ?? "completed" });
        const finding = await store.insert("finding", {
          runId: source.id,
          projectId: project.id,
          title: `Bug ${randomUUID()}`,
          severity: "medium",
          surface: project.origin,
          expected: "Saved content remains.",
          basis: "The page says Saved.",
          actual: "Saved content is gone.",
          steps: "Save, then reload.",
          impact: "People lose work.",
          suggestedFix: "Store the content.",
          evidenceIds: [randomUUID()],
          fingerprint: randomUUID(),
          status: "suspected",
        });
        return {
          finding,
          check: (changes: Partial<Run>) =>
            run({
              nativeCheck: {
                findingId: finding.id,
                sourceRunId: source.id,
                expected: finding.expected,
                actual: finding.actual,
                steps: finding.steps,
                surface: finding.surface,
              },
              ...changes,
            }),
        };
      };
      const result = (status: "still_failing" | "fixed") => ({
        fixResult: {
          status,
          evidenceId: randomUUID(),
          observedAt: new Date().toISOString(),
        },
      });
      // Runs the delivery loop as if every wait had passed.
      const sent = async (finding: Finding) => {
        await pool.query(
          "UPDATE lux_webhook_deliveries SET next_attempt_at=now() WHERE status='pending'",
        );
        const bodies: string[] = [];
        await deliverPendingWebhooks(
          20,
          Date.now() + 10000,
          async (_url, options) => {
            bodies.push(String(options.body));
            return {
              status: 200,
              headers: {},
              bytes: Buffer.alloc(0),
              cookies: [],
            };
          },
        );
        return bodies.filter((body) => body.includes(finding.title));
      };
      const delivery = async (finding: Finding) =>
        (
          await pool.query(
            "SELECT status,attempts,next_attempt_at>now() AS waiting FROM lux_webhook_deliveries WHERE finding_id=$1",
            [finding.id],
          )
        ).rows[0];

      const reproduced = await report();
      assert.deepEqual(await sent(reproduced.finding), []);
      assert.deepEqual(await delivery(reproduced.finding), {
        status: "pending",
        attempts: 0,
        waiting: true,
      });
      const check = await reproduced.check({ state: "running" });
      assert.deepEqual(await sent(reproduced.finding), []);
      await store.update("run", check.id, {
        state: "completed",
        ...result("still_failing"),
      });
      const [confirmed, ...again] = await sent(reproduced.finding);
      assert.match(confirmed!, /confirmed/i);
      assert.doesNotMatch(confirmed!, /suspected/i);
      assert.deepEqual(again, []);
      assert.deepEqual(await sent(reproduced.finding), []);

      const both = ["finding.confirmed", "finding.suspected"] as const;
      const missing = await report({ events: [...both] });
      await missing.check(result("fixed"));
      assert.deepEqual(await sent(missing.finding), []);
      assert.equal(await delivery(missing.finding), undefined);

      // Asking only for unchecked reports must not lose the ones that hold up.
      const reports = await report({ events: ["finding.suspected"] });
      await reports.check(result("still_failing"));
      assert.equal((await sent(reports.finding)).length, 1);

      // No check will come: say so to agents that ask, and only to them.
      for (const [name, options, checkRun] of [
        ["inconclusive check", {}, { state: "completed" }],
        ["blocked source run", { state: "blocked" }, undefined],
        ["budget used up", { reservedCents: 90 }, undefined],
      ] as const) {
        const loud = await report({ ...options, events: [...both] });
        const quiet = await report(options);
        if (checkRun) {
          await loud.check(checkRun);
          await quiet.check(checkRun);
        }
        const bodies = await sent(loud.finding);
        assert.equal(bodies.length, 1, name);
        assert.match(bodies[0]!, /suspected/i, name);
        assert.deepEqual(await sent(quiet.finding), [], name);
        assert.equal(await delivery(quiet.finding), undefined, name);
      }

      const late = await report({ events: [...both] });
      assert.deepEqual(await sent(late.finding), []);
      await pool.query(
        "UPDATE lux_webhook_deliveries SET created_at=now()-interval '4 hours' WHERE finding_id=$1",
        [late.finding.id],
      );
      assert.equal((await sent(late.finding)).length, 1);

      const unchecked = await report({ checks: false, events: [...both] });
      assert.equal((await sent(unchecked.finding)).length, 1);
      const silent = await report({ checks: false });
      assert.equal(await delivery(silent.finding), undefined);
    } finally {
      await database().end();
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
      for (const [key, value] of Object.entries(previous))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
  },
);
