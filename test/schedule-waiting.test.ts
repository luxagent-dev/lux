// Failure cases: a scheduled run that finds every slot taken is lost until its
// next scheduled time; it starts twice, or once for every retry; it waits for
// ever, past its next time, or outside its allowed hours; the wait looks like a
// missed time or an unhealthy schedule; a wait left by an older time shortens a
// new one; an error other than a full workspace is retried every minute.
// Real PostgreSQL and the real dispatcher. No provider session is created.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { invalidateProviderKey } from "../src/provider-key-storage.ts";
import { saveOpenAIKey } from "../src/account-openai.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Agent } from "../src/domain.ts";
import { dispatch } from "../src/dispatch.ts";
import { operationalHealth } from "../src/operation-backlog.ts";

const MINUTE = 60000;

test(
  "a scheduled run waits up to an hour for a run slot",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const source = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(source).pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: source });
    const schema = `schedule_waiting_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(source);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const values = {
      DATABASE_URL: url.toString(),
      APP_ORIGIN: "https://lux.example",
      LUX_HOSTED_ANTHROPIC_API_KEY: "",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      LUX_CSRF_SECRET: "test",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "test",
      CLERK_SECRET_KEY: "test",
      CLERK_WEBHOOK_SIGNING_SECRET: "test",
      CRON_SECRET: "test",
      S3_BUCKET: "test",
      AWS_REGION: "us-east-1",
    };
    const previous = new Map(
      Object.keys(values).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, values);
    const pool = database();
    let outage = false;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        assert.equal(request.method, "GET", "No paid session may be created");
        if (outage) return Response.json({ error: {} }, { status: 503 });
        const model = { id: "gpt-6.2-sol", object: "model" };
        return Response.json(
          request.url.endsWith("/models")
            ? { object: "list", data: [model] }
            : model,
        );
      },
    );
    try {
      await migrate(pool);
      const store = new PostgresStore(`clerk:${randomUUID()}`);
      await store.query(
        "INSERT INTO lux_limits(owner,concurrent_runs,monthly_cents) VALUES($1,1,100000)",
        [store.owner],
      );
      const create = async (name: string, schedule: object) => {
        const project = await store.insert(
          "project",
          projectSchema.parse({ origin: `https://${name}.example.test` }),
        );
        return store.insert("agent", {
          ...agentSchema.parse({
            projectId: project.id,
            mode: "vanilla",
            maxCostCents: 100,
            ...schedule,
          }),
          nextRunAt: Date.now() - 1000,
        });
      };
      const runs = async (agent: Agent) =>
        (await store.list("run")).filter((run) => run.agentId === agent.id);
      const reload = (agent: Agent) => store.get("agent", agent.id);
      const release = async () => {
        for (const run of await store.active())
          await store.update("run", run.id, { state: "completed" });
      };
      // The next dispatcher minute: whatever is due within it has come due.
      const tick = async (agent: Agent) => {
        const { nextRunAt } = await reload(agent);
        if (nextRunAt && nextRunAt <= Date.now() + MINUTE)
          await store.update("agent", agent.id, { nextRunAt: Date.now() - 1 });
        await dispatch();
        return reload(agent);
      };
      const earlier = new Date(Date.now() - 5 * MINUTE);
      const daily = {
        cronExpression: `${earlier.getUTCMinutes()} ${earlier.getUTCHours()} * * *`,
      };

      // The schedule is valid even if its billing account is not ready.
      const pending = await create("pending", daily);
      await dispatch();
      const skipped = await reload(pending);
      assert.equal((await runs(pending)).length, 0);
      assert.equal(skipped.skippedScheduledRuns, 1);
      assert.equal(
        skipped.lastScheduleSkipReason,
        "Scheduled runs need your own AI key.",
      );
      assert.ok(skipped.nextRunAt && skipped.nextRunAt > Date.now());
      await saveOpenAIKey(store, { apiKey: "sk-offline-test-key" });
      await invalidateProviderKey(store, "openai");
      await store.update("agent", pending.id, { nextRunAt: Date.now() - 1 });
      await dispatch();
      assert.equal(
        (await reload(pending)).lastScheduleSkipReason,
        "Your AI key was refused.",
      );
      assert.equal((await runs(pending)).length, 0);
      await saveOpenAIKey(store, { apiKey: "sk-offline-test-key" });
      await store.update("agent", pending.id, { nextRunAt: Date.now() - 1 });
      await dispatch();
      const recovered = await reload(pending);
      assert.equal((await runs(pending)).length, 1);
      assert.equal(recovered.lastScheduleSkipReason, undefined);
      assert.equal(recovered.skippedScheduledRuns, 2);
      await release();
      await store.update("agent", pending.id, { cronExpression: undefined });

      // Two daily agents share a time and the workspace has one slot.
      const first = await create("first", daily);
      const second = await create("second", daily);
      await dispatch();
      assert.equal((await runs(first)).length, 1);
      assert.equal((await runs(second)).length, 0);
      let waiting = await reload(second);
      const since = waiting.scheduleWaitingSince;
      assert.equal(since, second.nextRunAt);
      assert(waiting.nextRunAt! <= Date.now() + MINUTE);
      assert.equal(waiting.skippedScheduledRuns, undefined);
      const { backlogs } = await operationalHealth(store);
      assert.equal(
        backlogs.find((item) => item.stage === "schedule")!.overdue,
        0,
      );
      waiting = await tick(second);
      assert.equal(waiting.scheduleWaitingSince, since, "It is one wait.");
      await release();
      const started = await tick(second);
      assert.equal((await runs(second)).length, 1);
      assert.equal(started.scheduleWaitingSince, undefined);
      assert.equal(started.skippedScheduledRuns, undefined);
      assert(started.nextRunAt! > Date.now() + 20 * 60 * MINUTE);
      await tick(second);
      assert.equal((await runs(second)).length, 1, "It starts once.");

      // The second agent now holds the slot. Nothing waits longer than an hour.
      const hourAgo = Math.round(Date.now() - 59.9 * MINUTE);
      const time = new Date(hourAgo);
      const patient = await create("patient", {
        cronExpression: `${time.getUTCMinutes()} ${time.getUTCHours()} * * *`,
      });
      await dispatch();
      await store.update("agent", patient.id, {
        scheduleWaitingSince: hourAgo,
      });
      await pool.query(
        "UPDATE lux_schedule_waits SET due_at=$2,observed_since=$2 WHERE agent_id=$1",
        [patient.id, hourAgo],
      );
      const expired = await tick(patient);
      assert.equal(expired.scheduleWaitingSince, undefined);
      assert.equal(expired.skippedScheduledRuns, 1);
      assert.match(expired.lastScheduleSkipReason!, /run slot/i);
      assert(expired.nextRunAt! > Date.now() + 20 * 60 * MINUTE);

      // Nor past the next scheduled time, which would start a catch-up run.
      const frequent = await create("frequent", { intervalMinutes: 5 });
      await dispatch();
      await store.update("agent", frequent.id, {
        scheduleWaitingSince: Date.now() - 4.9 * MINUTE,
      });
      const replaced = await tick(frequent);
      assert.equal(replaced.skippedScheduledRuns, 1);
      assert.equal(replaced.scheduleWaitingSince, undefined);
      await store.update("agent", frequent.id, { intervalMinutes: 0 });

      // Nor outside the hours the customer allows.
      const hours = await create("hours", { intervalMinutes: 1440 });
      await dispatch();
      assert((await reload(hours)).scheduleWaitingSince);
      const yesterday = (new Date().getUTCDay() + 6) % 7;
      await store.update("agent", hours.id, {
        scheduleWindow: { ...hours.scheduleWindow, days: [yesterday] },
      });
      await release();
      const closed = await tick(hours);
      assert.equal((await runs(hours)).length, 0);
      assert(closed.nextRunAt! > Date.now() + MINUTE);
      assert.equal(closed.scheduleWaitingSince, undefined);

      // A wait that an edit left behind does not shorten a later one.
      const blocker = await create("blocker", daily);
      await dispatch();
      assert.equal((await runs(blocker)).length, 1);
      const edited = await create("edited", daily);
      await store.update("agent", edited.id, {
        scheduleWaitingSince: Date.now() - 1440 * MINUTE,
      });
      await dispatch();
      assert.equal(
        (await reload(edited)).scheduleWaitingSince,
        edited.nextRunAt,
      );
      await store.update("agent", edited.id, { cronExpression: undefined });

      // Another failure is still skipped, not retried every minute.
      await release();
      const broken = await create("broken", daily);
      outage = true;
      await dispatch();
      const failed = await reload(broken);
      assert.equal((await runs(broken)).length, 0);
      assert.equal(failed.scheduleWaitingSince, undefined);
      assert.equal(failed.skippedScheduledRuns, 1);
      assert.match(
        failed.lastScheduleSkipReason!,
        /could not complete the request/,
      );

      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/schedule-waiting.json",
        JSON.stringify(
          {
            environment: "Real PostgreSQL and dispatcher; offline model lookup",
            twoDailyAgentsOneSlot: {
              started: [
                (await runs(first)).length,
                (await runs(second)).length,
              ],
              skipped: (await reload(second)).skippedScheduledRuns ?? 0,
            },
            afterAnHour: expired.lastScheduleSkipReason,
          },
          null,
          2,
        ) + "\n",
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
      for (const [key, value] of previous)
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
  },
);
