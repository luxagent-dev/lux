import { randomBytes, randomUUID } from "node:crypto";
import { PostgresStore } from "./postgres.ts";
import { Runner } from "./runner.ts";
import { seal, digest } from "./secrets.ts";
import { ensure, redact } from "./domain.ts";
import type { AgentInput } from "./domain.ts";
import { prepareFix } from "./fix-check.ts";

export async function validateTestAgent(
  store: PostgresStore,
  agent: AgentInput,
) {
  const test = (
    await store.query(
      "SELECT * FROM lux_tests WHERE owner=$1 AND project_id=$2",
      [store.owner, agent.projectId],
    )
  ).rows[0];
  if (test) {
    ensure(
      !test.cleanup_requested_at &&
        new Date(test.expires_at).getTime() > Date.now(),
      "This test is closed or expired.",
      409,
    );
    ensure(
      agent.maxActions <= 40 &&
        agent.maxMinutes <= 10 &&
        agent.intervalMinutes === 0,
      "Tests allow at most 40 actions, 10 minutes, and no repeat schedule.",
    );
  }
  return test;
}

export function missingServices() {
  return [
    "APP_ORIGIN",
    "DATABASE_URL",
    "OPENAI_API_KEY",
    "LUX_CSRF_SECRET",
    "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
    "CLERK_SECRET_KEY",
    "LUX_ENCRYPTION_KEY",
    "CRON_SECRET",
    "FLY_APP",
    "FLY_API_TOKEN",
    "FLY_IMAGE",
    "S3_BUCKET",
    "AWS_REGION",
  ].filter((name) => !process.env[name]);
}

export async function enqueue(
  store: PostgresStore,
  agentId: string,
  scheduled = false,
  findingId?: string,
) {
  ensure(
    !missingServices().length,
    "Hosted services are not configured. Ask the operator to complete deployment.",
    503,
  );
  return store.transaction(async () => {
    await store.query(
      "INSERT INTO lux_limits(owner) VALUES($1) ON CONFLICT DO NOTHING",
      [store.owner],
    );
    const limits = (
      await store.query("SELECT * FROM lux_limits WHERE owner=$1", [
        store.owner,
      ])
    ).rows[0]!;
    const active = (
      await store.query(
        "SELECT count(*)::int AS count FROM lux_jobs WHERE owner=$1 AND state NOT IN ('retired','blocked')",
        [store.owner],
      )
    ).rows[0]!.count as number;
    ensure(
      active < limits.concurrent_runs,
      "Your concurrent run limit is reached.",
      429,
    );
    const fix = findingId ? await prepareFix(store, findingId) : undefined;
    const agent = fix?.snapshot.agent || (await store.get("agent", agentId));
    const test = await validateTestAgent(store, agent);
    if (test) {
      ensure(
        !(await store.list("run")).some(
          (r) => r.snapshot.project.id === agent.projectId,
        ),
        "Each test permits one run. Create a new test for another run.",
        409,
      );
    }
    const reservedMinutes = agent.maxMinutes + 10;
    const globalLimit = Number(process.env.LUX_MONTHLY_MINUTES || 10000);
    ensure(
      Number.isInteger(globalLimit) && globalLimit > 0,
      "Invalid global run-time limit.",
      503,
    );
    const globalUsage = await store.query(
      `INSERT INTO lux_usage(owner,month,minutes) VALUES('__platform__',date_trunc('month',now())::date,$1) ON CONFLICT(owner,month) DO UPDATE SET minutes=lux_usage.minutes+EXCLUDED.minutes WHERE lux_usage.minutes+EXCLUDED.minutes<=$2 RETURNING minutes`,
      [reservedMinutes, globalLimit],
    );
    ensure(
      reservedMinutes <= globalLimit && globalUsage.rowCount === 1,
      "The platform run-time allowance is reached.",
      429,
    );
    const usage = await store.query(
      `INSERT INTO lux_usage(owner,month,minutes) VALUES($1,date_trunc('month',now())::date,$2) ON CONFLICT(owner,month) DO UPDATE SET minutes=lux_usage.minutes+EXCLUDED.minutes WHERE lux_usage.minutes+EXCLUDED.minutes<=$3 RETURNING minutes`,
      [store.owner, reservedMinutes, limits.monthly_minutes],
    );
    ensure(
      reservedMinutes <= limits.monthly_minutes && usage.rowCount === 1,
      "Your monthly run-time allowance is reached.",
      429,
    );
    const run = await new Runner(store).startRun(agent.id, scheduled, fix);
    const token = randomBytes(32).toString("base64url");
    await store.query(
      `INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,expires_at) VALUES($1,$2,$3,$4,$5,$6)`,
      [
        run.id,
        store.owner,
        digest(token),
        seal(token, run.id),
        randomUUID(),
        new Date(Date.now() + (agent.maxMinutes + 15) * 60000),
      ],
    );
    return run;
  });
}
export async function command(
  store: PostgresStore,
  runId: string,
  name: string,
  message?: string,
) {
  return store.transaction(async () => {
    const run = await store.get("run", runId);
    ensure(
      !run.fixCheck || name !== "message",
      "A fix check cannot change its saved procedure.",
      409,
    );
    ensure(
      !["completed", "stopped", "failed"].includes(run.state),
      "Run has already ended.",
      409,
    );
    const job = (
      await store.query(
        "SELECT state FROM lux_jobs WHERE owner=$1 AND run_id=$2",
        [store.owner, runId],
      )
    ).rows[0];
    if (name === "close") {
      ensure(
        job?.state === "retired" && run.state === "blocked",
        "Only a blocked run with a removed worker can be closed.",
        409,
      );
      await store.event(
        runId,
        "User closed this run after manual review. Outstanding resource cleanup was not certified by Lux.",
      );
      return store.update("run", runId, {
        state: "failed",
        error:
          "Closed after manual review. Inspect resource records for any cleanup that Lux could not verify.",
      });
    }
    ensure(
      job && ["queued", "launching", "active"].includes(job.state),
      "The worker is unavailable. Review cleanup and start a new run.",
      409,
    );
    if (name === "pause") {
      ensure(
        ["queued", "running", "verifying"].includes(run.state),
        "Run cannot pause now.",
        409,
      );
      await store.update("run", runId, {
        state: "pausing",
        remainingMs: Math.max(0, run.deadline - Date.now()),
      });
    } else if (name === "stop")
      await store.update("run", runId, {
        state: "stopping",
        stopReason: "Stopped by user",
      });
    else if (name === "resume")
      ensure(
        ["paused", "blocked"].includes(run.state),
        "Run cannot resume now.",
        409,
      );
    else
      ensure(
        name === "message" &&
          message?.trim() &&
          ["running", "verifying"].includes(run.state),
        "No running session for this message.",
        409,
      );
    await store.query(
      "INSERT INTO lux_commands(id,owner,run_id,command,message) VALUES($1,$2,$3,$4,$5)",
      [randomUUID(), store.owner, runId, name, redact(message)],
    );
    await store.event(
      runId,
      `${name.charAt(0).toUpperCase() + name.slice(1)} requested.`,
    );
    return store.get("run", runId);
  });
}
