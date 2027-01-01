// The schedule queue on real PostgreSQL with a simulated clock. Agents on local
// workers need no provider, and no provider session is created for the others.
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import {
  AutomationLookupError,
  runScheduleBatch,
  withAutomationDispatch,
} from "../src/automation-grants.ts";
import { queueTurns } from "../src/dispatch.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { enqueueScheduled } from "../src/hosted-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { captureScheduleWaits } from "../src/schedule-waits.ts";
import { seal } from "../src/secrets.ts";
import { directoryGrant } from "./directory-company.ts";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { pageFixture, person } from "./page-fixture.ts";
import { publicGithub } from "./public-github.ts";

export const MINUTE = 60000;
export type Fixture = Awaited<ReturnType<typeof pageFixture>>;

export async function queueFixture(t: TestContext) {
  const f = await pageFixture();
  t.after(() => f.close());
  const storage = await enterpriseStorage();
  t.after(() => storage.close());
  const github = publicGithub({ "acme/shop": ["main", "next"] });
  t.after(() => github.restore());
  const settings = {
    LUX_RUNTIME: "local",
    LUX_LOCAL_INSTANCE: "lux-local-0123456789abcdef",
    LUX_WORKER_IMAGE: "a".repeat(64),
    LUX_WORKER_ORIGIN: "http://host.containers.internal:1",
    LUX_WORKER_SECCOMP: "/offline",
    LUX_HOSTED_ANTHROPIC_API_KEY: "sk-ant-offline-test",
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_offline",
    CLERK_SECRET_KEY: "sk_test_offline",
    CLERK_WEBHOOK_SIGNING_SECRET: "offline",
    CRON_SECRET: "offline",
  };
  const previous = Object.keys(settings).map(
    (key) => [key, process.env[key]] as const,
  );
  t.after(() => {
    for (const [key, value] of previous)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  Object.assign(process.env, settings);
  const transport = globalThis.fetch;
  t.mock.method(
    globalThis,
    "fetch",
    async (...args: Parameters<typeof fetch>) => {
      const url = new URL(new Request(...args).url);
      if (url.hostname !== "api.anthropic.com") return transport(...args);
      return Response.json(
        url.pathname.startsWith("/v1/models/")
          ? { id: url.pathname.split("/").at(-1) }
          : { data: [], has_more: false },
      );
    },
  );
  return f;
}

// Every case gets its own hour, still in PostgreSQL's past.
export function clock(t: TestContext) {
  const due = Math.floor(Date.now() / MINUTE) * MINUTE - 180 * MINUTE;
  const time = new Date(due);
  const state = {
    now: due + 5000,
    due,
    cronExpression: `${time.getUTCMinutes()} ${time.getUTCHours()} * * *`,
  };
  t.mock.method(Date, "now", () => state.now);
  return state;
}
export type Clock = ReturnType<typeof clock>;
export type Workspace = Awaited<ReturnType<typeof workspace>>;

export async function workspace(f: Fixture, company: boolean | string = false) {
  const owner =
    typeof company === "string"
      ? company
      : company
        ? `workspace:${randomUUID()}`
        : person();
  const store = new PostgresStore(owner, f.pool);
  if (company === true)
    await f.pool.query(
      "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Acme',$2)",
      [owner, person()],
    );
  await f.pool.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true) ON CONFLICT DO NOTHING",
    [owner, seal("offline", `${owner}:openai`)],
  );
  await f.pool.query(
    "INSERT INTO lux_limits(owner,concurrent_runs,monthly_cents) VALUES($1,1,100000) ON CONFLICT DO NOTHING",
    [owner],
  );
  const agent = async (
    at: Clock,
    changes: object = {},
    origin = `https://p${randomUUID()}.example.test`,
  ) => {
    const project = await store.insert(
      "project",
      projectSchema.parse({ origin }),
    );
    const { id } = await store.insert("agent", {
      ...agentSchema.parse({
        projectId: project.id,
        execution: "local_worker",
        maxCostCents: 5,
        schedulePaymentMethod: "customer_key",
        cronExpression: at.cronExpression,
      }),
      nextRunAt: at.due,
      ...changes,
    });
    return id;
  };
  const read = (id: string) => store.get("agent", id);
  const runs = async () => (await store.list("run")).length;
  const reserved = async () =>
    (
      await f.pool.query(
        `SELECT (SELECT count(*) FROM lux_reservations WHERE owner=$1)::int AS keys,
           (SELECT count(*) FROM lux_prepaid_reservations WHERE owner=$1)::int AS credits`,
        [owner],
      )
    ).rows[0] as { keys: number; credits: number };
  const finish = async () => {
    for (const run of await store.active())
      await store.update("run", run.id, { state: "completed" });
    await f.pool.query("DELETE FROM lux_jobs WHERE owner=$1", [owner]);
  };
  const clear = () =>
    f.pool.query("DELETE FROM lux_records WHERE owner=$1 AND kind='agent'", [
      owner,
    ]);
  return { owner, store, agent, read, runs, reserved, finish, clear };
}

// Let an administrator's service account start this company agent.
export async function delegate(w: Workspace, id: string, actor: string) {
  const account = randomUUID();
  await w.store.query(
    "INSERT INTO lux_workspace_service_accounts(id,owner,name,role,created_by) VALUES($1,$2,'Checks','operator',$3)",
    [account, w.owner, actor],
  );
  await directoryGrant(w.store, actor, id, account);
}

// One dispatch of the queue, as the dispatcher runs it.
export async function tick(f: Fixture) {
  const captured = Date.now();
  await captureScheduleWaits(f.pool, captured);
  const rows = await queueTurns(captured, captured + 3000);
  await withAutomationDispatch(() =>
    runScheduleBatch(rows, captured + 9000, (row) =>
      enqueueScheduled(
        new PostgresStore(row.owner, f.pool),
        row.id,
        false,
        undefined,
        captured,
      ).catch((error) => {
        if (!(error instanceof AutomationLookupError)) throw error;
      }),
    ),
  );
  return rows;
}
