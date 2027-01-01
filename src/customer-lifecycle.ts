import { workspaceHistory } from "./workspace-history.ts";
import { runFinished } from "./run-transitions.ts";
import { agentSettingsRevision } from "./agent-settings.ts";
import { cleanupFields, evaluateRunCleanup } from "./run-cleanup.ts";
import type { CleanupRun } from "./run-cleanup.ts";
import {
  accountLimitsSchema,
  customerTestSchema,
  credentialNameSchema,
} from "./customer-inputs.ts";
import { localRuntime } from "./runtime.ts";
import { accountLimits } from "./account-allowances.ts";
import { randomUUID } from "node:crypto";
import * as z from "zod";
import {
  ensure,
  prepareProject,
  projectPatchSchema,
  projectRevision,
  projectSchema,
} from "./domain.ts";
import { editProject } from "./project-edit.ts";
import { requireAutomationAuthority } from "./automation-grants.ts";
import { requireProjectAccessIdle } from "./project-access.ts";
import { PostgresStore } from "./postgres.ts";
import type { Resource } from "./domain.ts";
import { jsonBody } from "./request-body.ts";
import { command, usageLedger } from "./hosted-runs.ts";
import {
  evidenceRetention,
  saveEvidenceRetention,
} from "./evidence-retention.ts";

export function hostedProject(input: unknown) {
  const project = projectSchema.parse(input);
  requirePublicProject(project);
  return project;
}

function requirePublicProject(project: { allowLocal: boolean }) {
  ensure(
    !project.allowLocal || localRuntime(),
    "Hosted projects cannot access private networks.",
  );
}

export async function runCleanup(store: PostgresStore, id: string) {
  return (await runsCleanup(store, [await store.get("run", id)]))[0]!;
}

export async function runsCleanup(store: PostgresStore, runs: CleanupRun[]) {
  if (!runs.length) return [];
  const ids = runs.map((run) => run.id);
  // One question, because this often runs inside a transaction, where questions
  // can only follow each other.
  const { rows } = await store.query(
    `SELECT
      (SELECT coalesce(json_agg(json_build_object('run_id',run_id,'state',state,
          'machine_id',machine_id,'expires_at',expires_at)),'[]')
        FROM lux_jobs WHERE owner=$1 AND run_id=ANY($2::uuid[])) AS workers,
      (SELECT coalesce(json_agg(data ORDER BY sequence),'[]')
        FROM lux_records WHERE owner=$1 AND kind='resource' AND data->>'runId'=ANY($2::text[])) AS resources,
      (SELECT coalesce(json_agg(json_build_object('run_id',run_id,'session_id',session_id,'closed',closed)),'[]')
        FROM lux_sessions WHERE owner=$1 AND run_id=ANY($2::uuid[])) AS sessions`,
    [store.owner, ids],
  );
  const saved = rows[0] as {
    workers: {
      run_id: string;
      state: string;
      machine_id: string | null;
      expires_at: string;
    }[];
    resources: Resource[];
    sessions: { run_id: string; session_id: string; closed: boolean }[];
  };
  const workers = new Map(
    saved.workers.map(({ run_id, state, machine_id, expires_at }) => [
      run_id,
      { state, machine_id, expires_at: new Date(expires_at) },
    ]),
  );
  const resourcesByRun = new Map(ids.map((id) => [id, [] as Resource[]]));
  for (const resource of saved.resources)
    resourcesByRun.get(resource.runId)?.push(resource);
  const sessionsByRun = new Map(
    ids.map((id) => [id, [] as { session_id: string; closed: boolean }[]]),
  );
  for (const { run_id, session_id, closed } of saved.sessions)
    sessionsByRun.get(run_id)?.push({ session_id, closed });
  return runs.map((run) => {
    const worker = workers.get(run.id) || null;
    const resources = resourcesByRun.get(run.id) || [];
    const sessions = sessionsByRun.get(run.id) || [];
    return {
      worker,
      resources,
      sessions,
      cleanupComplete: evaluateRunCleanup(run, worker, sessions, resources)
        .cleanupComplete,
    };
  });
}

// Whether cleanup is confirmed for every run of an agent or project. A saved run
// also holds its settings and report, so read only the fields the rule needs and
// unpack each run once.
export async function cleanupConfirmed(
  store: PostgresStore,
  { agentId, projectId }: { agentId?: string; projectId?: string },
) {
  const { rows } = await store.query(
    `SELECT jsonb_build_object(${cleanupFields.map((field) => `'${field}',run->'${field}'`).join(",")},
       'snapshot',jsonb_build_object('agent',jsonb_build_object('mode',run#>'{snapshot,agent,mode}'))) AS run
     FROM (SELECT data||'{}'::jsonb AS run FROM lux_records
       WHERE owner=$1 AND kind='run' AND ($2::text IS NULL OR data->>'agentId'=$2)
       AND ($3::text IS NULL OR data#>>'{snapshot,project,id}'=$3) OFFSET 0) saved`,
    [store.owner, agentId ?? null, projectId ?? null],
  );
  const reports = await runsCleanup(
    store,
    rows.map((row) => row.run as CleanupRun),
  );
  return reports.every((report) => report.cleanupComplete);
}

export async function testReport(store: PostgresStore, id: string) {
  const row = (
    await store.query("SELECT * FROM lux_tests WHERE owner=$1 AND id=$2", [
      store.owner,
      z.string().uuid().parse(id),
    ])
  ).rows[0];
  ensure(row, "Test record not found.", 404);
  const runs = await store.listRuns({ projectId: row.project_id });
  const cleanup = await runsCleanup(store, runs);
  const details = [];
  for (const [index, run] of runs.entries()) {
    details.push({
      run,
      ...cleanup[index]!,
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
      details.every((d) => d.cleanupComplete),
    retention:
      "Run records and finding summaries remain saved. Evidence follows account retention. Closed model sessions are not a provider-record deletion claim. This record does not certify public sign-up.",
  };
}

export async function cleanupTest(store: PostgresStore, id: string) {
  return store.transaction(async () => {
    const report = await testReport(store, id);
    await store.query(
      "UPDATE lux_tests SET cleanup_requested_at=COALESCE(cleanup_requested_at,now()) WHERE owner=$1 AND id=$2",
      [store.owner, id],
    );
    for (const agent of await store.projectAgents(report.project_id))
      await store.update("agent", agent.id, {
        intervalMinutes: 0,
        cronExpression: undefined,
        nextRunAt: undefined,
      });
    for (const { run, worker } of report.runs) {
      if (
        (!worker || ["queued", "launching", "active"].includes(worker.state)) &&
        !runFinished(run) &&
        run.state !== "stopping"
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
    const saved = accountLimits(store);
    const [usage, limits, retention] = await Promise.all([
      usageLedger(store, saved),
      saved,
      evidenceRetention(store),
    ]);
    return send({
      owner: store.owner,
      evidenceRetention: retention,
      limits: {
        concurrent_runs: usage.concurrentRuns,
        monthly_cents: usage.monthlyCents,
      },
      allowance: {
        concurrent_runs: limits.allowed_concurrent_runs,
        monthly_cents: limits.allowed_monthly_cents,
      },
      ...usage,
    });
  }
  if (path === "/api/account/evidence-retention" && method === "PUT")
    return send(
      await saveEvidenceRetention(store, await jsonBody(request, 128)),
    );
  if (path === "/api/account" && method === "PUT") {
    const limits = accountLimitsSchema.parse(await jsonBody(request));
    return store.transaction(async () => {
      const allowed = await accountLimits(store);
      ensure(
        limits.concurrentRuns <= allowed.allowed_concurrent_runs &&
          limits.monthlyCents <= allowed.allowed_monthly_cents,
        "Requested limits exceed your account allowance. Ask the operator to raise it.",
        409,
      );
      await store.query(
        "INSERT INTO lux_limits(owner) VALUES($1) ON CONFLICT DO NOTHING",
        [store.owner],
      );
      const changed = await store.query(
        "UPDATE lux_limits SET concurrent_runs=$2,monthly_cents=$3 WHERE owner=$1 RETURNING concurrent_runs,monthly_cents",
        [store.owner, limits.concurrentRuns, limits.monthlyCents],
      );
      ensure(changed.rowCount, "Account limits could not be updated.", 409);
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
      const input = customerTestSchema.parse(await jsonBody(request));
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
        const project = await store.insert(
          "project",
          prepareProject(projectInput, await store.list("project")),
        );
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
    if (kind === "agent" && entity[2]) {
      const agent = await store.get("agent", entity[2]);
      const project = await store.get("project", agent.projectId);
      return Response.json(agent, {
        headers: {
          "Cache-Control": "no-store",
          ETag: `"${agentSettingsRevision(agent, project.origin)}"`,
        },
      });
    }
    if (entity[2]) {
      const project = await store.get("project", entity[2]);
      return Response.json(project, {
        headers: {
          "Cache-Control": "no-store",
          ETag: projectRevision(project),
        },
      });
    }
    return send(
      (await workspaceHistory(store, { kind, pageSize: 100 })).items.map(
        ({
          latestRun: _latestRun,
          projectName: _projectName,
          projectOrigin: _projectOrigin,
          credentialNames: _credentialNames,
          ...record
        }) => record,
      ),
    );
  }
  if (entity?.[2] && entity[1] === "projects" && method === "PATCH") {
    const id = entity[2];
    const body = await jsonBody(request);
    const patch = projectPatchSchema.parse(body);
    return store.transaction(async () => {
      const current = await store.get("project", id);
      const expected = request.headers.get("if-match");
      ensure(
        !expected || expected === projectRevision(current),
        "This project changed. Review it again.",
        412,
      );
      const agents = await store.projectAgents(id);
      for (const agent of agents)
        requireAutomationAuthority(store, agent.automationId);
      const { next, accessChanged } = editProject(
        current,
        patch,
        (await store.list("project")).filter((p) => p.id !== id),
        agents,
      );
      requirePublicProject(next);
      ensure(
        !current.privateRepository || current.origin === next.origin,
        "This project reads a private repository. Start a new investigation for another one.",
        409,
      );
      if (accessChanged) await requireProjectAccessIdle(store, id);
      const saved = await store.update("project", id, next);
      return Response.json(saved, {
        headers: { "Cache-Control": "no-store", ETag: projectRevision(saved) },
      });
    });
  }
  if (entity?.[2] && method === "DELETE") {
    const id = entity[2],
      kind = entity[1] === "projects" ? "project" : "agent";
    return store.transaction(async () => {
      await store.get(kind, id);
      ensure(
        await cleanupConfirmed(
          store,
          kind === "project" ? { projectId: id } : { agentId: id },
        ),
        "Finish and verify resource cleanup before deletion.",
        409,
      );
      if (kind === "project") {
        ensure(
          !(await store.projectAgents(id)).length,
          "Delete the project's agents first.",
          409,
        );
        await store.query(
          "DELETE FROM lux_secrets WHERE owner=$1 AND project_id=$2",
          [store.owner, id],
        );
        await store.query(
          "DELETE FROM lux_files WHERE owner=$1 AND project_id=$2",
          [store.owner, id],
        );
        for (const table of ["lux_private_repositories", "lux_private_code"])
          await store.query(
            `DELETE FROM ${table} WHERE owner=$1 AND project_id=$2`,
            [store.owner, id],
          );
      }
      await store.query(
        "DELETE FROM lux_records WHERE owner=$1 AND kind=$2 AND id=$3",
        [store.owner, kind, id],
      );
      return send({
        deleted: true,
        retained:
          "Historical run records and finding summaries; evidence follows account retention",
      });
    });
  }
  const credential = path.match(
    /^\/api\/projects\/([a-f0-9-]{36})\/credentials$/,
  );
  if (credential && method === "DELETE") {
    const input = credentialNameSchema.parse(await jsonBody(request));
    ensure(
      !input.name.startsWith("api:"),
      "Use the api-tokens endpoint for saved API tokens.",
    );
    ensure(
      input.name !== "login",
      "Use the login-credentials endpoint for a test login.",
    );
    return store.transaction(async () => {
      await store.get("project", credential[1]!);
      ensure(
        await cleanupConfirmed(store, { projectId: credential[1]! }),
        "Finish resource cleanup before removing credentials.",
        409,
      );
      await store.query(
        "DELETE FROM lux_secrets WHERE owner=$1 AND project_id=$2 AND name=$3",
        [store.owner, credential[1], input.name],
      );
      return send({ deleted: true });
    });
  }
}
