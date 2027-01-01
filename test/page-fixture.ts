import type { TestContext } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { queryWaits } from "./query-waits.ts";
import { sessionRequest } from "../src/customer-requests.ts";
import { csrf, hostedAPI } from "../src/hosted-api.ts";
import { database, PostgresStore } from "../src/postgres.ts";

export const person = () =>
  `clerk:user_${randomUUID().replaceAll("-", "").slice(0, 24)}`;

// A company workspace whose pages open the way a signed-in browser opens them.
export async function pageFixture() {
  const db = await performanceDatabase();
  Object.assign(process.env, {
    DATABASE_URL: db.url,
    APP_ORIGIN: "https://lux.test",
    LUX_CSRF_SECRET: "page-fixture-secret-value-123456789012",
    LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  });
  // With this set, every database write also saves a time to storage.
  delete process.env.CRON_SECRET;
  const pool = database();
  const boss = person();
  const workspace = `workspace:${randomUUID()}`;
  const join = (actor: string, role: string) =>
    pool.query(
      "INSERT INTO lux_workspace_members(id,owner,actor,email,role) VALUES($1,$2,$3,$4,$5)",
      [randomUUID(), workspace, actor, `${actor.slice(-6)}@lux.test`, role],
    );
  await pool.query(
    "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Company',$2)",
    [workspace, boss],
  );
  await join(boss, "admin");
  const open = (
    path: string,
    {
      actor = boss,
      owner = workspace,
      method = "GET",
      body,
    }: {
      actor?: string;
      owner?: string;
      method?: string;
      body?: unknown;
    } = {},
  ) =>
    sessionRequest(
      new Request(`https://lux.test/api${path}`, {
        method,
        headers: {
          origin: "https://lux.test",
          "content-type": "application/json",
          "x-lux-csrf": csrf(owner),
          "x-lux-workspace": owner,
        },
        ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
      }),
      actor,
      (request, store) =>
        hostedAPI(request, actor, undefined, store, {
          userId: actor.slice("clerk:".length),
          email: "boss@lux.test",
        }),
      "sess_test",
    );
  return {
    db,
    pool,
    boss,
    workspace,
    store: new PostgresStore(workspace, pool),
    join,
    open,
    save: async (kind: string, data: object, owner = workspace) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [owner, kind, id, { id, createdAt: new Date().toISOString(), ...data }],
      );
      return id;
    },
    // Opens the page first, so connections and modules are ready. The clock
    // stands still, because the first request of a new minute also deletes old
    // request counts, and that is one more question.
    waits: async (
      t: TestContext,
      path: string,
      options?: Parameters<typeof open>[1],
    ) => {
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      try {
        await Promise.all(Array.from({ length: 4 }, () => open(path, options)));
        return await queryWaits(t, () => open(path, options));
      } finally {
        t.mock.timers.reset();
      }
    },
    close: async () => {
      await pool.end();
      await db.close();
    },
  };
}
