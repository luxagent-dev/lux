// Failures: one customer's slow provider holds up the automatic checks of every
// other customer; the starts use every database connection and wait for each
// other; a customer gets two checks; one that fails stops the others; the work
// that follows starts before the checks have ended.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { agentSchema, projectSchema, type Finding } from "../src/domain.ts";
import { dispatch } from "../src/dispatch.ts";
import { missingServices } from "../src/hosted-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";
import { verificationSettingsSchema } from "../src/verification-settings.ts";
import { workTogether } from "./work-together.ts";

test(
  "automatic checks of several customers start together",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    for (const name of missingServices()) process.env[name] = "local-test";
    for (const method of ["log", "info", "warn", "error"] as const)
      t.mock.method(console, method, () => {});
    const checks = workTogether();
    const asked: string[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const { hostname, pathname } = new URL(request.url);
        assert.equal(hostname, "api.openai.com", request.url);
        if (!pathname.startsWith("/v1/models/"))
          return new Response("{}", { status: 400 });
        const key = request.headers
          .get("authorization")!
          .replace("Bearer ", "");
        asked.push(key);
        await checks.work();
        return key === "sk-refused"
          ? new Response("{}", { status: 401 })
          : Response.json({ id: "model", object: "model" });
      },
    );
    try {
      await f.pool.query(
        "INSERT INTO lux_platform_limits(owner,concurrent_runs) VALUES('__platform__',50) ON CONFLICT(owner) DO UPDATE SET concurrent_runs=50",
      );
      const customers: {
        store: PostgresStore;
        finding: Finding;
        key: string;
      }[] = [];
      for (let index = 0; index < 7; index++) {
        const store = new PostgresStore(person(), f.pool);
        const key = index === 2 ? "sk-refused" : `sk-customer-${index}`;
        await f.pool.query(
          "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
          [store.owner, seal(key, `${store.owner}:openai`)],
        );
        const project = await store.insert("project", {
          ...projectSchema.parse({
            origin: `https://shop${index}.example.com`,
          }),
          verificationSettings: verificationSettingsSchema.parse({
            enabled: true,
          }),
          verificationEnabledAt: new Date(Date.now() - 60000).toISOString(),
        });
        const agent = await store.insert(
          "agent",
          agentSchema.parse({
            projectId: project.id,
            mode: "vanilla",
            maxCostCents: 20,
          }),
        );
        const run = await store.insert("run", {
          agentId: agent.id,
          snapshot: { project, agent },
          execution: "openai_hosted",
          state: "completed",
          phase: "explore",
          actions: 0,
          verifierSessionIds: [],
          deadline: Date.now(),
          cleanPasses: 0,
          discoveryVersion: 1,
        });
        const finding = await store.insert("finding", {
          runId: run.id,
          projectId: project.id,
          title: "Checkout fails",
          impact: "Customers cannot pay.",
          suggestedFix: "Accept the card.",
          severity: "high",
          surface: `https://shop${index}.example.com/`,
          expected: "Loads",
          actual: "Error",
          steps: "Open",
          basis: "Public page",
          evidenceIds: [randomUUID()],
          status: "confirmed",
          fingerprint: randomUUID(),
        });
        customers.push({ store, finding, key });
      }
      const host = {
        list: async () => [],
        destroy: async () => {},
      } as unknown as Parameters<typeof dispatch>[0];
      checks.expect(3);
      await dispatch(host);
      assert.equal(checks.most, 3);
      const starts = async () =>
        Promise.all(
          customers.map(
            async ({ store }) =>
              (await store.list("run")).filter((run) => run.nativeCheck).length,
          ),
        );
      assert.deepEqual(await starts(), [1, 1, 0, 1, 1, 1, 1], String(asked));
      assert.equal(checks.open, 0);
      assert.deepEqual(
        asked.toSorted(),
        customers.map(({ key }) => key).toSorted(),
      );
      for (const { store, finding } of customers)
        assert(
          (await store.get("finding", finding.id)).verificationAutoAttemptedAt,
        );
      await dispatch(host);
      assert.deepEqual(await starts(), [1, 1, 0, 1, 1, 1, 1]);
    } finally {
      await f.close();
    }
  },
);
