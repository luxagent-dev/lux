import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { PostgresStore } from "../src/postgres.ts";
import { reservePrepaid } from "../src/prepaid.ts";
import { saveRegression, updateRegression } from "../src/regression-tests.ts";
import { Runner } from "../src/runner.ts";

process.env.LUX_HOSTED_ANTHROPIC_API_KEY = "offline-test";

function fixture(mode: "vanilla" | "first" = "vanilla") {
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
    active: () => [],
    event: () => {},
    findingHistory: () => ({ findings: [finding], runs: [] }),
    forRun: (kind: string) => (kind === "evidence" ? [evidence] : []),
    insert: (kind: string, data: object) =>
      (records[kind] = { ...data, id: randomUUID() }),
    update: (kind: string, _id: string, data: object) =>
      (records[kind] = { ...records[kind], ...data }),
    query: () => assert.fail("Unexpected credit hold"),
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
