import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performanceDatabase } from "./performance-database.ts";
import { createLux } from "./local-server.ts";
import { seedRunState } from "./run-fixture.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { PostgresStore } from "../src/postgres.ts";
import { csrf, failure, hostedAPI } from "../src/hosted-api.ts";

// The browser uses the existing offline shell; all finding operations execute
// the production handlers against PostgreSQL. Identity transport is synthetic.
export async function findingFeatureFixture() {
  const database = await performanceDatabase();
  // Background workers must use the same isolated schema as API requests.
  process.env.DATABASE_URL = database.url;
  const directory = await mkdtemp(join(tmpdir(), "lux-finding-feature-"));
  const reader = `user_${randomUUID()}`,
    owner = `clerk:${reader}`;
  process.env.OPENAI_API_KEY = "offline-synthetic";
  process.env.LUX_CSRF_SECRET = randomBytes(32).toString("hex");
  const app = await createLux({ directory, worker: false, port: 0 });
  process.env.APP_ORIGIN = app.origin;
  const store = new PostgresStore(owner, database.pool);
  const project = app.store.insert(
    "project",
    projectSchema.parse({
      name: "Fieldwork",
      origin: "https://fieldwork.example",
    }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name: "Checkout",
    }),
  );
  const run = await app.runner.startRun(agent.id);
  await seedRunState(app.store, run.id, "completed");
  const evidence = app.store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "http",
    contextId: run.id,
    action: { method: "POST", path: "/checkout" },
    observation: {
      url: "https://fieldwork.example/checkout",
      status: 422,
      body: "Saved address was rejected.",
    },
  });
  const findings = [
    "Discount prevents customers from placing an order",
    "Saved address disappears during checkout",
  ].map((title, i) =>
    app.store.insert("finding", {
      projectId: project.id,
      runId: run.id,
      title,
      surface: "https://fieldwork.example/checkout",
      severity: i ? "medium" : "high",
      status: "confirmed",
      expected: "Customers can place an order with their saved address.",
      actual: "Checkout rejects the saved address.",
      steps: "Open checkout, select a saved address, and place the order.",
      basis: "Checkout supports saved addresses.",
      impact: "Customers cannot complete their order.",
      suggestedFix: "Retain the saved address during checkout validation.",
      verification: "Reproduced in a fresh session.",
      evidenceIds: [evidence.id],
      fingerprint: `feature-${i}`,
    }),
  );
  for (const kind of [
    "project",
    "agent",
    "run",
    "evidence",
    "finding",
  ] as const)
    for (const record of app.store.list(kind))
      await database.pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [owner, kind, record.id, JSON.stringify(record)],
      );
  const original = app.server.listeners("request")[0]!;
  let failNext = "";
  app.server.removeAllListeners("request");
  app.server.on("request", async (req, res) => {
    const path = new URL(req.url || "/", app.origin).pathname;
    if (
      !/^\/api(?:\/v1)?\/findings(?:\/|$)/.test(path) &&
      !/^\/api(?:\/v1)?\/projects\/[^/]+\/(repairs|linear)$/.test(path) &&
      !/^\/api(?:\/v1)?\/integrations\/linear(?:\/|$)/.test(path) &&
      !/^\/api(?:\/v1)?\/(?:account\/webhooks?(?:\/|$)|integrations\/jira$)/.test(
        path,
      )
    )
      return (original as (r: typeof req, s: typeof res) => void)(req, res);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let response: Response;
    try {
      if (failNext && path.endsWith(failNext)) {
        failNext = "";
        response = Response.json(
          { error: "Temporarily unavailable." },
          { status: 503 },
        );
      } else {
        const credential = String(req.headers.authorization || "").replace(
          "Bearer ",
          "",
        );
        const account = credential === "other" ? "clerk:user_other" : owner;
        response = await hostedAPI(
          new Request(app.origin + req.url, {
            method: req.method,
            headers: {
              ...Object.fromEntries(
                Object.entries(req.headers).filter(
                  ([, v]) => typeof v === "string",
                ) as [string, string][],
              ),
              origin: app.origin,
              "x-lux-csrf": csrf(account),
            },
            body: ["GET", "HEAD"].includes(req.method || "GET")
              ? undefined
              : Buffer.concat(chunks),
          }),
          account,
          credential
            ? {
                id: credential,
                owner: account,
                scopes:
                  credential === "read"
                    ? ["read"]
                    : credential === "runner"
                      ? ["read", "write", "run"]
                      : ["read", "write", "credentials"],
              }
            : undefined,
          new PostgresStore(account, database.pool),
          account === owner
            ? { userId: reader, email: "reader@fieldwork.example" }
            : { userId: "user_other" },
        );
      }
    } catch (cause) {
      response = failure(cause);
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  return {
    ...app,
    databaseUrl: database.url,
    // The offline shell's own records; pages outside the finding routes read these.
    localStore: app.store,
    store,
    pool: database.pool,
    reader,
    owner,
    project,
    findings,
    failNext: (suffix: string) => {
      failNext = suffix;
    },
    close: async () => {
      await app.close();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
