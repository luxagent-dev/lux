import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ensure, projectSchema } from "./domain.ts";
import { PostgresStore } from "./postgres.ts";
import { jsonBody } from "./hosted-api.ts";
import { command } from "./hosted-runs.ts";

export function hostedProject(input: unknown) {
  const project = projectSchema.parse(input);
  ensure(
    !project.allowLocal,
    "Hosted projects cannot access private networks.",
  );
  ensure(
    project.origin !== process.env.APP_ORIGIN &&
      project.mcps.every(
        (c) => new URL(c.url).origin !== process.env.APP_ORIGIN,
      ),
    "Lux cannot be a test target.",
  );
  return project;
}

export async function testReport(store: PostgresStore, id: string) {
  const row = (
    await store.query("SELECT * FROM lux_tests WHERE owner=$1 AND id=$2", [
      store.owner,
      z.string().uuid().parse(id),
    ])
  ).rows[0];
  ensure(row, "Test record not found.", 404);
  const runs = (await store.list("run")).filter(
    (r) => r.snapshot.project.id === row.project_id,
  );
  const details = [];
  for (const run of runs) {
    const jobs = await store.query(
      "SELECT state,machine_id,expires_at FROM lux_jobs WHERE owner=$1 AND run_id=$2",
      [store.owner, run.id],
    );
    const resources = await store.forRun("resource", run.id);
    const sessions = await store.query(
      "SELECT session_id,closed FROM lux_sessions WHERE owner=$1 AND run_id=$2",
      [store.owner, run.id],
    );
    details.push({
      run,
      worker: jobs.rows[0] || null,
      sessions: sessions.rows,
      resources,
      findings: await store.forRun("finding", run.id),
      coverage: await store.forRun("coverage", run.id),
      exportUrl: `/api/v1/runs/${run.id}/export`,
    });
  }
  return {
    ...row,
    runs: details,
    cleanupComplete:
      Boolean(row.cleanup_requested_at) &&
      details.every(
        (d) =>
          d.worker?.state === "retired" &&
          d.sessions.every((s) => s.closed) &&
          d.resources.every((r) => r.state === "complete"),
      ),
    retention:
      "Run records and evidence are retained. Closed model sessions are not a provider-record deletion claim. This record does not certify public sign-up.",
  };
}

export async function cleanupTest(store: PostgresStore, id: string) {
  return store.transaction(async () => {
    const report = await testReport(store, id);
    await store.query(
      "UPDATE lux_tests SET cleanup_requested_at=COALESCE(cleanup_requested_at,now()) WHERE owner=$1 AND id=$2",
      [store.owner, id],
    );
    for (const agent of (await store.list("agent")).filter(
      (a) => a.projectId === report.project_id,
    ))
      await store.update("agent", agent.id, {
        intervalMinutes: 0,
        nextRunAt: undefined,
      });
    for (const { run, worker } of report.runs) {
      if (
        worker &&
        ["queued", "launching", "active"].includes(worker.state) &&
        !["completed", "stopped", "failed", "stopping"].includes(run.state)
      )
        await command(store, run.id, "stop");
    }
    const result = await testReport(store, id);
    // Keep target credentials until the worker finishes target-resource cleanup.
    if (result.cleanupComplete) {
      await store.query(
        "DELETE FROM lux_secrets WHERE owner=$1 AND project_id=$2",
        [store.owner, result.project_id],
      );
      await store.query(
        "UPDATE lux_tests SET cleanup_completed_at=COALESCE(cleanup_completed_at,now()) WHERE owner=$1 AND id=$2",
        [store.owner, id],
      );
    }
    return result;
  });
}

export async function customerLifecycle(
  request: Request,
  store: PostgresStore,
  path: string,
): Promise<Response | undefined> {
  const method = request.method;
  const send = (value: unknown, status = 200) =>
    Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
  if (path === "/api/account" && method === "GET") {
    const limits = (
      await store.query(
        "SELECT concurrent_runs,monthly_minutes FROM lux_limits WHERE owner=$1",
        [store.owner],
      )
    ).rows[0] || { concurrent_runs: 2, monthly_minutes: 300 };
    const usage =
      (
        await store.query(
          "SELECT minutes FROM lux_usage WHERE owner=$1 AND month=date_trunc('month',now())::date",
          [store.owner],
        )
      ).rows[0]?.minutes || 0;
    return send({ owner: store.owner, limits, reservedMinutes: usage });
  }
  if (path === "/api/account" && method === "PUT") {
    const limits = z
      .object({
        concurrentRuns: z.number().int().min(1).max(2),
        monthlyMinutes: z.number().int().min(1).max(300),
      })
      .strict()
      .parse(await jsonBody(request));
    return store.transaction(async () => {
      await store.query(
        "INSERT INTO lux_limits(owner) VALUES($1) ON CONFLICT DO NOTHING",
        [store.owner],
      );
      const changed = await store.query(
        "UPDATE lux_limits SET concurrent_runs=$2,monthly_minutes=$3 WHERE owner=$1 AND concurrent_runs >= $2 AND monthly_minutes >= $3 RETURNING concurrent_runs,monthly_minutes",
        [store.owner, limits.concurrentRuns, limits.monthlyMinutes],
      );
      ensure(
        changed.rowCount,
        "Customers can only lower limits. Ask the operator to raise them.",
        409,
      );
      return send(changed.rows[0]);
    });
  }
  if (path === "/api/tests") {
    if (method === "GET")
      return send(
        (
          await store.query(
            "SELECT * FROM lux_tests WHERE owner=$1 ORDER BY created_at DESC",
            [store.owner],
          )
        ).rows,
      );
    if (method === "POST") {
      const input = z
        .object({
          name: z.string().trim().min(1).max(100),
          project: projectSchema,
        })
        .strict()
        .parse(await jsonBody(request));
      const projectInput = hostedProject(input.project);
      return store.transaction(async () => {
        const active = await store.query(
          "SELECT id FROM lux_tests WHERE owner=$1 AND cleanup_completed_at IS NULL",
          [store.owner],
        );
        ensure(
          !active.rowCount,
          "Clean up the current test before creating another.",
          409,
        );
        const project = await store.insert("project", projectInput);
        const id = randomUUID();
        await store.query(
          "INSERT INTO lux_tests(id,owner,project_id,name,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 hour')",
          [id, store.owner, project.id, input.name],
        );
        return send(
          {
            ...(await testReport(store, id)),
            project,
            limits: {
              maxRuns: 1,
              maxActions: 40,
              maxMinutes: 10,
              intervalMinutes: 0,
            },
          },
          201,
        );
      });
    }
  }
  const test = path.match(/^\/api\/tests\/([a-f0-9-]{36})(\/cleanup)?$/);
  if (test) {
    if (method === "GET" && !test[2])
      return send(await testReport(store, test[1]!));
    if (method === "POST" && test[2]) {
      const result = await cleanupTest(store, test[1]!);
      return send(result, result.cleanupComplete ? 200 : 202);
    }
  }
  const entity = path.match(/^\/api\/(projects|agents)(?:\/([a-f0-9-]{36}))?$/);
  if (entity && method === "GET") {
    const kind = entity[1] === "projects" ? "project" : "agent";
    return send(
      entity[2] ? await store.get(kind, entity[2]) : await store.list(kind),
    );
  }
  if (entity?.[2] && method === "DELETE") {
    const id = entity[2],
      kind = entity[1] === "projects" ? "project" : "agent";
    return store.transaction(async () => {
      await store.get(kind, id);
      const runs = (await store.list("run")).filter((r) =>
        kind === "project" ? r.snapshot.project.id === id : r.agentId === id,
      );
      for (const run of runs) {
        const job = (
          await store.query(
            "SELECT state FROM lux_jobs WHERE owner=$1 AND run_id=$2",
            [store.owner, run.id],
          )
        ).rows[0];
        ensure(
          job?.state === "retired" &&
            (await store.forRun("resource", run.id)).every(
              (r) => r.state === "complete",
            ),
          "Finish and verify resource cleanup before deletion.",
          409,
        );
      }
      if (kind === "project") {
        ensure(
          !(await store.list("agent")).some((a) => a.projectId === id),
          "Delete the project's agents first.",
          409,
        );
        await store.query(
          "DELETE FROM lux_secrets WHERE owner=$1 AND project_id=$2",
          [store.owner, id],
        );
      }
      await store.query(
        "DELETE FROM lux_records WHERE owner=$1 AND kind=$2 AND id=$3",
        [store.owner, kind, id],
      );
      return send({
        deleted: true,
        retained: "Historical run records and evidence",
      });
    });
  }
  const credential = path.match(
    /^\/api\/projects\/([a-f0-9-]{36})\/credentials$/,
  );
  if (credential && method === "DELETE") {
    const input = z
      .object({ name: z.string().min(1).max(100) })
      .strict()
      .parse(await jsonBody(request));
    return store.transaction(async () => {
      await store.get("project", credential[1]!);
      const runs = (await store.list("run")).filter(
        (r) => r.snapshot.project.id === credential[1],
      );
      for (const run of runs) {
        const job = (
          await store.query(
            "SELECT state FROM lux_jobs WHERE owner=$1 AND run_id=$2",
            [store.owner, run.id],
          )
        ).rows[0];
        ensure(
          job?.state === "retired" &&
            (await store.forRun("resource", run.id)).every(
              (r) => r.state === "complete",
            ),
          "Finish resource cleanup before removing credentials.",
          409,
        );
      }
      await store.query(
        "DELETE FROM lux_secrets WHERE owner=$1 AND project_id=$2 AND name=$3",
        [store.owner, credential[1], input.name],
      );
      return send({ deleted: true });
    });
  }
}
