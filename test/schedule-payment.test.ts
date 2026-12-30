import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { PostgresStore } from "../src/postgres.ts";
import { reservePrepaid } from "../src/prepaid.ts";
import { saveRegression, updateRegression } from "../src/regression-tests.ts";
import { csrf, hostedAPI } from "../src/hosted-api.ts";
import { SCHEMA_VERSION } from "../src/schema.ts";
import { Runner } from "../src/runner.ts";

process.env.LUX_HOSTED_ANTHROPIC_API_KEY = "offline-test";

function fixture(
  mode: "vanilla" | "first" = "vanilla",
  providers: string[] = [],
) {
  const project = {
    ...projectSchema.parse({
      name: "Shop",
      origin: "https://shop.example.test",
    }),
    id: randomUUID(),
  };
  const agent = {
    ...agentSchema.parse({
      projectId: project.id,
      name: "Shop",
      task: "Check the shop homepage",
      mode,
      model: "claude-sonnet-5-5",
      intervalMinutes: 60,
      schedulePaymentMethod: "prepaid",
    }),
    id: randomUUID(),
  };
  const run = {
    id: randomUUID(),
    state: "completed",
    snapshot: { agent, project },
  };
  const url = project.origin + "/";
  const evidence = {
    id: randomUUID(),
    kind: "http",
    phase: "verify",
    action: { identity: "verifier", method: "GET", url },
    observation: { url, status: 500 },
  };
  const finding = {
    id: randomUUID(),
    runId: run.id,
    projectId: project.id,
    title: "Shop homepage",
    status: "confirmed",
    surface: "/",
    steps: "Open the homepage",
    expected: "200",
    actual: "500",
    evidenceIds: [evidence.id],
    assertion: { field: "status", operator: "equals", value: 200 },
  };
  const records: Record<string, object> = {
    project,
    agent,
    run,
    finding,
    evidence,
  };
  const store = {
    transaction: (work: () => Promise<unknown>) => work(),
    get: (kind: string) => records[kind],
    list: () => [],
    projectAgents: () => [records.agent],
    regressionAgents: () => [records.agent],
    active: () => [],
    hydrate: (item: object) => item,
    event: () => {},
    findingHistory: () => ({ findings: [finding], runs: [] }),
    forRun: (kind: string) => (kind === "evidence" ? [evidence] : []),
    insert: (kind: string, data: object) =>
      (records[kind] = { ...data, id: randomUUID() }),
    update: (kind: string, _id: string, data: object) =>
      (records[kind] = { ...records[kind], ...data }),
    pool: {},
    owner: "clerk:user_test",
    query: (sql: string) => {
      if (sql.includes("lux_connectors"))
        return { rows: [{ origins: [project.origin] }] };
      if (sql.includes("lux_migrations"))
        return { rows: [{ version: SCHEMA_VERSION }] };
      if (sql.includes("lux_saved_provider_keys"))
        return {
          rows: providers.map((provider) => ({
            provider,
            id: "default",
            validated: true,
            is_default: true,
          })),
        };
      if (sql.includes("lux_openai_keys") || sql.includes("lux_tests"))
        return { rows: [], rowCount: 0 };
      assert.fail("Unexpected query: " + sql);
    },
  } as unknown as PostgresStore;
  return { store, finding, agent };
}

for (const mode of ["vanilla", "first"] as const) {
  test(`a new ${mode} regression schedule starts without a credit hold`, async () => {
    const { store, finding } = fixture(mode);
    const saved = await saveRegression(store, finding.id);
    await updateRegression(store, saved.id, {
      intervalMinutes: 60,
      maxScheduledRuns: 2,
    });
    const due = await store.update("agent", saved.id, {
      nextRunAt: Date.now() - 1000,
    });
    const run = await new Runner(store).startRun(
      due.id,
      true,
      undefined,
      "schedule",
      due.schedulePaymentMethod,
    );
    await reservePrepaid(store, run);
    assert.equal(run.billing?.mode, "customer_key");
    assert.equal(due.schedulePaymentMethod, undefined);
  });
}

function editor(providers: string[] = []) {
  const { store, agent } = fixture("vanilla", providers);
  process.env.APP_ORIGIN = "https://lux.example.test";
  process.env.LUX_CSRF_SECRET = "offline-test";
  return async (settings: object) => {
    const response = await hostedAPI(
      new Request(`${process.env.APP_ORIGIN}/api/agents/${agent.id}`, {
        method: "PUT",
        headers: {
          origin: process.env.APP_ORIGIN!,
          "content-type": "application/json",
          "x-lux-csrf": csrf(store.owner),
        },
        body: JSON.stringify({
          ...agent,
          schedulePaymentMethod: undefined,
          ...settings,
        }),
      }),
      store.owner,
      undefined,
      store,
    );
    assert.equal(response.status, 200);
    return response.json();
  };
}

for (const changes of [{ name: "New name" }, { model: "claude-opus-5-5" }]) {
  test(`saving ${Object.keys(changes)[0]} keeps the schedule payment choice`, async () => {
    const save = editor();
    assert.equal((await save(changes)).schedulePaymentMethod, "prepaid");
    assert.equal(
      (await save({ ...changes, schedulePaymentMethod: "customer_key" }))
        .schedulePaymentMethod,
      "customer_key",
    );
  });
}

test("changing to GPT requires choosing a provider key for the schedule", async () => {
  const save = editor();
  await assert.rejects(
    save({ model: "gpt-6-luna" }),
    /Lux credits run Anthropic models/,
  );
  const change = { model: "gpt-6-luna", schedulePaymentMethod: "customer_key" };
  await assert.rejects(save(change), /GPT-6 Luna needs an OpenAI key/);
  const withKey = editor(["openai"]);
  assert.equal((await withKey(change)).schedulePaymentMethod, "customer_key");
});

test("a local worker needs a provider key for the schedule", async () => {
  const save = editor();
  await assert.rejects(
    save({ execution: "local_worker", connectorId: randomUUID() }),
    /Lux credits run in the hosted sandbox/,
  );
});

test("a compatible model change keeps credits while the server has them turned off", async () => {
  delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
  try {
    const save = editor();
    const saved = await save({ model: "claude-opus-5-5" });
    assert.equal(saved.schedulePaymentMethod, "prepaid");
    await save({ schedulePaymentMethod: "customer_key" });
    await assert.rejects(
      save({ schedulePaymentMethod: "prepaid" }),
      /Lux credits are unavailable/,
    );
  } finally {
    process.env.LUX_HOSTED_ANTHROPIC_API_KEY = "offline-test";
  }
});
