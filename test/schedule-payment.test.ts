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
  // Read back only the fields a JSON record would store.
  const persist = (kind: string, data: object) =>
    (records[kind] = JSON.parse(JSON.stringify(data)));
  const defaults: object[] = [];
  const keys = providers.map((provider) => ({
    provider,
    id: "default",
    name: "Main",
    revision: 1,
    validated: true,
    is_default: true,
  }));
  const rows = [{ data: agent, archived: false }];
  const store = {
    transaction: (work: () => Promise<unknown>) => work(),
    get: (kind: string, id: string) =>
      kind === "run" && id === run.id ? run : records[kind],
    list: () => [],
    projectAgents: () => [records.agent],
    regressionAgents: () => [records.agent],
    active: () => [],
    hydrate: (item: object) => item,
    event: () => {},
    findingHistory: () => ({ findings: [finding], runs: [] }),
    forRun: (kind: string) => (kind === "evidence" ? [evidence] : []),
    insert: (kind: string, data: object) =>
      persist(kind, { ...data, id: randomUUID() }),
    update: (kind: string, _id: string, data: object) =>
      persist(kind, { ...records[kind], ...data }),
    pool: {},
    owner: "clerk:user_test",
    query: (sql: string, args: unknown[]) => {
      if (sql.includes("INSERT INTO lux_launch_defaults")) {
        const settings = JSON.parse(String(args[1]));
        defaults.push(settings);
        return { rows: [{ settings }] };
      }
      if (sql.includes("FROM lux_records a LEFT JOIN lux_tests")) {
        rows[0]!.data = records.agent as typeof agent;
        return { rows };
      }
      if (sql.includes("lux_connectors"))
        return { rows: [{ origins: [project.origin] }] };
      if (sql.includes("lux_migrations"))
        return { rows: [{ version: SCHEMA_VERSION }] };
      if (sql.includes("lux_saved_provider_keys")) return { rows: keys };
      if (sql.includes("lux_openai_keys") || sql.includes("lux_tests"))
        return { rows: [], rowCount: 0 };
      assert.fail("Unexpected query: " + sql);
    },
  } as unknown as PostgresStore;
  return { store, finding, agent, defaults, rows, keys };
}

for (const mode of ["vanilla", "first"] as const) {
  test(`a new ${mode} regression schedule starts without a credit hold`, async () => {
    const { store, finding } = fixture(mode);
    const saved = await saveRegression(store, finding.id);
    assert.equal(saved.schedulePaymentMethod, undefined);
    const again = await request(
      store,
      `/findings/${finding.id}/regression`,
      {},
      "POST",
    );
    assert.equal(again.id, saved.id);
    const schedule = {
      intervalMinutes: 60,
      maxScheduledRuns: 2,
      maxMinutes: 5,
    };
    const enabled = await request(
      store,
      `/regressions/${saved.id}`,
      schedule,
      "PUT",
    );
    assert.equal(enabled.schedulePaymentMethod, undefined);
    const path = `/agents/${saved.id}`;
    const edited = await request(store, path, { intervalMinutes: 90 });
    assert.equal(edited.schedulePaymentMethod, undefined);
    const replaced = await request(
      store,
      path,
      { ...saved, ...schedule },
      "PUT",
    );
    assert.equal(replaced.schedulePaymentMethod, undefined);
    await request(store, "/account/launch-defaults", {
      model: "claude-opus-5-5",
      applyToExistingAgents: true,
    });
    const due = await store.update("agent", saved.id, {
      nextRunAt: Date.now() - 1000,
    });
    assert.equal(due.model, "claude-opus-5-5");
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

    // Re-saving the same finding keeps a choice made on the test itself.
    await request(store, path, { schedulePaymentMethod: "prepaid" });
    const existing = await saveRegression(store, finding.id);
    assert.equal(existing.id, saved.id);
    assert.equal(existing.schedulePaymentMethod, "prepaid");
    const updated = await updateRegression(store, saved.id, schedule);
    assert.equal(updated.schedulePaymentMethod, "prepaid");
  });
}

async function request(
  store: PostgresStore,
  path: string,
  body: object,
  verb: "PATCH" | "PUT" | "POST" = "PATCH",
  expected = verb === "POST" ? 201 : 200,
) {
  process.env.APP_ORIGIN = "https://lux.example.test";
  process.env.LUX_CSRF_SECRET = "offline-test";
  const response = await hostedAPI(
    new Request(`${process.env.APP_ORIGIN}/api${path}`, {
      method: verb,
      headers: {
        origin: process.env.APP_ORIGIN,
        "content-type": "application/json",
        "x-lux-csrf": csrf(store.owner),
      },
      body: JSON.stringify(body),
    }),
    store.owner,
    undefined,
    store,
  );
  assert.equal(response.status, expected);
  return response.json();
}

function editor(providers: string[] = []) {
  const { store, agent } = fixture("vanilla", providers);
  return (settings: object) =>
    request(
      store,
      `/agents/${agent.id}`,
      {
        ...agent,
        schedulePaymentMethod: undefined,
        ...settings,
      },
      "PUT",
    );
}

for (const changes of [
  { name: "New name" },
  { model: "claude-opus-5-5" },
  { intervalMinutes: 90 },
]) {
  test(`saving ${Object.keys(changes)[0]} keeps the schedule payment choice`, async () => {
    const save = editor();
    assert.equal((await save(changes)).schedulePaymentMethod, "prepaid");
    assert.equal(
      (await save({ ...changes, schedulePaymentMethod: "customer_key" }))
        .schedulePaymentMethod,
      "customer_key",
    );
    assert.equal((await save(changes)).schedulePaymentMethod, "customer_key");
  });
}

for (const method of ["prepaid", "customer_key"] as const) {
  test(`editing and restarting a schedule preserves ${method}`, async () => {
    const { store, agent } = fixture();
    await store.update("agent", agent.id, { schedulePaymentMethod: method });
    for (const changes of [
      { name: "Review" },
      { intervalMinutes: 0 },
      { intervalMinutes: 90 },
    ]) {
      const saved = await request(store, `/agents/${agent.id}`, changes);
      assert.equal(saved.schedulePaymentMethod, method);
      if ("intervalMinutes" in changes)
        assert.equal(
          Boolean(saved.nextRunAt),
          Boolean(changes.intervalMinutes),
        );
    }
  });

  test(`bulk model changes keep ${method} where supported`, async () => {
    const { store, agent } = fixture("vanilla", [
      "openai",
      "google",
      "anthropic",
    ]);
    const change = async (model: string, expected: string) => {
      const path = "/account/launch-defaults";
      const body = { model, applyToExistingAgents: true };
      const before = await store.get("agent", agent.id);
      const confirmation =
        before.schedulePaymentMethod === expected
          ? {}
          : {
              confirmScheduleChanges: (
                await request(store, path, body, "PATCH", 409)
              ).revision,
            };
      const result = await request(store, path, { ...body, ...confirmation });
      assert.equal(result.agentModels.updated[0].id, agent.id);
      const saved = await store.get("agent", agent.id);
      assert.equal(saved.model, model);
      assert.equal(saved.schedulePaymentMethod, expected);
    };
    for (const model of ["gpt-6-luna", "gemini-4-carbon"]) {
      await store.update("agent", agent.id, { schedulePaymentMethod: method });
      await change("claude-opus-5-5", method);
      await change(model, "customer_key");
      await change("claude-sonnet-5-5", "customer_key");
    }
    await store.update("agent", agent.id, {
      execution: "local_worker",
      connectorId: randomUUID(),
      schedulePaymentMethod: method,
    });
    await change("claude-opus-5-5", "customer_key");
  });
}

const path = "/account/launch-defaults";
const bulk = {
  model: "gpt-6-luna",
  applyToExistingAgents: true,
  maxMinutes: 12,
};

test("the review keeps the selected key only for the same provider", async () => {
  const { store, agent, keys } = fixture("vanilla", ["anthropic", "openai"]);
  keys.push({ ...keys[0]!, id: "team", name: "Team", is_default: false });
  await store.update("agent", agent.id, {
    execution: "local_worker",
    connectorId: randomUUID(),
    providerKeyId: "team",
  });
  const same = await request(
    store,
    path,
    { ...bulk, model: "claude-opus-5-5" },
    "PATCH",
    409,
  );
  assert.equal(same.schedules[0].keyName, "Team");
  const other = await request(store, path, bulk, "PATCH", 409);
  assert.equal(other.schedules[0].keyName, "Main");
});

test("the payment review covers the complete bulk change", async () => {
  const { store, agent, defaults } = fixture("vanilla", ["openai"]);
  const review = await request(store, path, bulk, "PATCH", 409);
  assert.equal(review.code, "schedule_payment_confirmation_required");
  assert.equal(review.model, bulk.model);
  assert.deepEqual(review.schedules, [
    {
      id: agent.id,
      name: agent.name,
      from: "prepaid",
      to: "customer_key",
      provider: "openai",
      keyName: "Main",
      scheduled: true,
      execution: "openai_hosted",
    },
  ]);
  assert.match(review.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(defaults, []);
  assert.deepEqual(await store.get("agent", agent.id), agent);
  const confirmed = { ...bulk, confirmScheduleChanges: review.revision };
  const saved = await request(store, path, confirmed);
  assert.deepEqual(defaults, [{ model: bulk.model, maxMinutes: 12 }]);
  assert.equal(saved.agentModels.updated.length, 1);
  assert.equal(
    (await store.get("agent", agent.id)).schedulePaymentMethod,
    "customer_key",
  );
  const again = await request(store, path, confirmed, "PATCH", 409);
  assert.deepEqual(again.schedules, []);
  assert.equal(defaults.length, 1);
});

test("confirmation follows the current agents, workspace and request", async () => {
  const { store, agent, defaults, rows } = fixture("vanilla", [
    "openai",
    "google",
  ]);
  const review = await request(store, path, bulk, "PATCH", 409);
  const confirm = { ...bulk, confirmScheduleChanges: review.revision };
  const stale = async (patch = {}, expected = 1) => {
    const before = await store.get("agent", agent.id);
    const updated = await request(
      store,
      path,
      { ...confirm, ...patch },
      "PATCH",
      409,
    );
    assert.notEqual(updated.revision, review.revision);
    assert.equal(updated.schedules.length, expected);
    assert.deepEqual(await store.get("agent", agent.id), before);
    assert.deepEqual(defaults, []);
    return updated.schedules[0];
  };
  assert.equal((await stale({ model: "gemini-4-carbon" })).provider, "google");
  await stale({ model: "claude-sonnet-5-5" }, 0);
  await stale({ maxMinutes: 15 });
  const wrong = await request(
    store,
    path,
    { ...bulk, confirmScheduleChanges: "unrecognized" },
    "PATCH",
    409,
  );
  assert.deepEqual(wrong, review);
  const another = Object.assign(Object.create(store) as PostgresStore, {
    owner: "clerk:user_other",
  });
  const foreign = await request(another, path, confirm, "PATCH", 409);
  assert.deepEqual(foreign.schedules, review.schedules);
  assert.notEqual(foreign.revision, review.revision);
  const other = { ...agent, id: randomUUID(), name: "Daily review" };
  rows.push({ data: other, archived: false });
  await stale({}, 2);
  rows.pop();
  rows[0]!.archived = true;
  await stale({}, 0);
  rows[0]!.archived = false;
  await store.update("agent", agent.id, { name: "New name" });
  assert.equal((await stale()).name, "New name");
  await store.update("agent", agent.id, {
    name: agent.name,
    execution: "local_worker",
    connectorId: randomUUID(),
  });
  assert.equal((await stale()).execution, "local_worker");
  await store.update("agent", agent.id, {
    execution: undefined,
    connectorId: undefined,
    schedulePaymentMethod: "customer_key",
  });
  await stale({}, 0);
});

for (const source of ["default", "agent"]) {
  test(`bulk changes identify the unchecked ${source} key`, async () => {
    const { store, agent, keys, defaults } = fixture("vanilla", ["anthropic"]);
    const key = { ...keys[0]!, id: "team", name: "Team", validated: false };
    if (source === "agent") keys.push({ ...key, is_default: false });
    else keys[0] = key;
    const before = await store.update("agent", agent.id, {
      execution: "local_worker",
      connectorId: randomUUID(),
      providerKeyId: source === "agent" ? key.id : undefined,
    });
    await assert.rejects(
      request(store, path, { ...bulk, model: "claude-opus-5-5" }),
      { code: "anthropic_key_required", message: /billing key "team"/ },
    );
    assert.deepEqual(defaults, []);
    assert.deepEqual(await store.get("agent", agent.id), before);
  });
}

test("provider keys are checked before listing schedules", async () => {
  const { store, agent, defaults } = fixture();
  await assert.rejects(request(store, path, bulk), /needs an OpenAI key/);
  assert.deepEqual(defaults, []);
  assert.deepEqual(await store.get("agent", agent.id), agent);
  delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
  try {
    await assert.rejects(request(store, path, bulk), /needs an OpenAI key/);
  } finally {
    process.env.LUX_HOSTED_ANTHROPIC_API_KEY = "offline-test";
  }
  await store.update("agent", agent.id, {
    execution: "local_worker",
    connectorId: randomUUID(),
  });
  await assert.rejects(
    request(store, path, { ...bulk, model: "claude-opus-5-5" }),
    /needs an Anthropic key/,
  );
  assert.deepEqual(defaults, []);
});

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
    const { store, agent } = fixture();
    await request(store, "/account/launch-defaults", {
      model: "claude-opus-5-5",
      applyToExistingAgents: true,
    });
    const bulk = await store.get("agent", agent.id);
    assert.equal(bulk.model, "claude-opus-5-5");
    assert.equal(bulk.schedulePaymentMethod, "prepaid");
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
