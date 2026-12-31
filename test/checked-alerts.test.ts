// Every new bug alerts at once; the automatic second check only adds to it.
// Real PostgreSQL, queue and delivery loop; only the outgoing request and the
// check's result are synthetic.
//
// event                                    | effect
// new bug, whatever its stored status      | send at once, checks on or off
// second check reproduced it               | nothing more is sent
// second check did not reproduce it        | one follow-up to who got the alert
// second check inconclusive                | nothing more is sent
// later check of a fix did not reproduce   | nothing: that is a fix
//
// Failures: an alert waits for a check; an agent saved with one older event
// name misses bugs; an agent with no bug alerts gets one, or the follow-up; the
// follow-up is sent twice, looks like a new bug, or goes out after a fix check
// a person asked for; a snoozed bug sends one; a check whose finding was
// erased can't finish.
import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore, database } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Finding, Run } from "../src/domain.ts";
import {
  deleteWebhook,
  deliverPendingWebhooks,
  saveWebhook,
} from "../src/outgoing-webhook.ts";
import { newProjectVerification } from "../src/verification-settings.ts";

test(
  "every bug alerts at once, and a failed second check follows up",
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
          events?: ("finding.confirmed" | "finding.suspected" | "run.failed")[];
          checks?: boolean;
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
                verificationReservedCents: 0,
              }),
        });
        const agent = await store.insert(
          "agent",
          agentSchema.parse({
            projectId: project.id,
            ...(options.events ? { notificationEvents: options.events } : {}),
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
        const source = await run({});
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
          // Checks finish the way a real one does: result first, then state.
          check: async (status?: "still_failing" | "fixed", asked = false) => {
            const saved = await run({
              state: "running",
              nativeCheck: {
                findingId: finding.id,
                sourceRunId: source.id,
                expected: finding.expected,
                actual: finding.actual,
                steps: finding.steps,
                surface: finding.surface,
              },
            });
            if (!asked)
              await store.update("finding", finding.id, {
                verificationAutoAttemptedAt: new Date().toISOString(),
              });
            if (status) await store.update("run", saved.id, result(status));
            await store.update("run", saved.id, { state: "completed" });
          },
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
      const types = async (finding: Finding) =>
        (await sent(finding)).map(
          (body) => (JSON.parse(body) as { type: string }).type,
        );

      for (const events of [
        undefined,
        ["finding.confirmed"],
        ["finding.suspected"],
      ] as const)
        for (const checks of [true, false]) {
          const { finding } = await report({
            checks,
            ...(events ? { events: [...events] } : {}),
          });
          assert.deepEqual(await types(finding), ["finding.suspected"]);
          assert.deepEqual(await types(finding), []);
        }

      const reproduced = await report();
      assert.equal((await types(reproduced.finding)).length, 1);
      await reproduced.check("still_failing");
      assert.deepEqual(await types(reproduced.finding), []);

      const inconclusive = await report();
      assert.equal((await types(inconclusive.finding)).length, 1);
      await inconclusive.check();
      assert.deepEqual(await types(inconclusive.finding), []);

      const missing = await report();
      assert.equal((await types(missing.finding)).length, 1);
      await missing.check("fixed");
      const [body, ...again] = await sent(missing.finding);
      assert.deepEqual(again, []);
      const followUp = JSON.parse(body!) as {
        type: string;
        finding: { id: string; url: string };
      };
      assert.equal(followUp.type, "finding.not_reproduced");
      assert.equal(followUp.finding.id, missing.finding.id);
      const { slug } = (
        await store.query("SELECT lux_workspace_slug($1) AS slug", [
          store.owner,
        ])
      ).rows[0];
      assert(slug && missing.finding.code);
      assert.equal(
        followUp.finding.url,
        `https://lux.test/${slug}/finding/${missing.finding.code}`,
      );
      // Someone asks for another check later: that is about a fix.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await missing.check("fixed", true);
      assert.deepEqual(await types(missing.finding), []);

      const fixed = await report({ checks: false });
      assert.equal((await types(fixed.finding)).length, 1);
      await fixed.check("fixed", true);
      assert.deepEqual(await types(fixed.finding), []);

      const quiet = await report({ events: ["run.failed"] });
      assert.deepEqual(await types(quiet.finding), []);
      await quiet.check("fixed");
      assert.deepEqual(await types(quiet.finding), []);

      const snoozed = await report();
      assert.equal((await types(snoozed.finding)).length, 1);
      await store.update("finding", snoozed.finding.id, {
        snoozedUntil: new Date(Date.now() + 86_400_000).toISOString(),
      });
      await snoozed.check("fixed");
      assert.deepEqual(await types(snoozed.finding), []);

      const erased = await report();
      assert.equal((await types(erased.finding)).length, 1);
      await pool.query("DELETE FROM lux_records WHERE id=$1", [
        erased.finding.id,
      ]);
      await erased.check("fixed", true);
      assert.deepEqual(await types(erased.finding), []);

      await deleteWebhook(store, "automation");
      await saveWebhook(store, {
        kind: "github",
        repository: "example/lux-events",
        token: randomBytes(24).toString("base64url"),
      });
      const github = await report();
      assert.equal((await sent(github.finding)).length, 1);
      await github.check("fixed");
      const dispatches = await sent(github.finding);
      assert.equal(dispatches.length, 1);
      const dispatch = JSON.parse(dispatches[0]!);
      assert.equal(dispatch.event_type, "lux_finding_not_reproduced");
      assert.equal(dispatch.client_payload.finding.id, github.finding.id);
      assert.equal(
        dispatch.client_payload.finding.url,
        `https://lux.test/#finding/${github.finding.id}`,
      );
      assert(github.finding.code);
      assert(!dispatches[0]!.includes(slug));
      assert(!dispatches[0]!.includes(github.finding.code));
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
