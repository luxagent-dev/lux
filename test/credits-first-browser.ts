// Failure cases: someone without a saved key starts on a model that credits
// can't pay for, so Start asks for an AI key; a saved key, a chosen default
// model, a workspace policy or a server without credits is ignored when Lux
// picks the model; an agent saved without a model looks like it moved to Claude;
// a schedule that nobody set to credits starts to spend them; a scheduled run
// starts without enough credits, holds the wrong amount or takes the balance
// below zero; a skipped schedule leaves a run or a hold behind; a schedule is
// saved with credits on a model or a machine they can't pay for; changing every
// agent's model fails because one schedule uses credits; the page asks for a key
// when the credits ran out, or offers credits to a member who can't buy them;
// an agent is created on, or moved to, a provider that has no saved key and
// that credits can't pay for, whether that is OpenAI or Google; a default model
// that can't run is saved; a refused change leaves some agents changed; an agent
// from before the rule can no longer be renamed; the rule applies on a server
// without credits; the form lets someone save such an agent, or doesn't say how
// to go on; an old agent without a key only gets the key form, and is never
// offered Claude; switching starts a run, holds credits or moves a schedule to
// credits; a member who can't add keys is told to add one; the form scrolls
// sideways on a phone.
// Built dashboard, real handlers and PostgreSQL; sign-in, GitHub and Anthropic
// are synthetic, so nothing is charged.
// Evidence: test-results/enterprise/credits-first-browser.
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { testMatrix } from "../scripts/test-cases.mjs";
import {
  chooseAgentModel,
  closeAgentSetting,
  nameAgent,
  openAgentSetting,
} from "./agent-actions.ts";
import { insideOpenMenu } from "./ui-audit.ts";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { publicGithub } from "./public-github.ts";
import { MODELS } from "../src/models.ts";
import { PostgresStore } from "../src/postgres.ts";
import { suggestedCostCents } from "../src/run-advice.ts";
import { settlePrepaid } from "../src/prepaid.ts";
import { settleReservation } from "../src/account-allowances.ts";
import { Runner } from "../src/runner.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import {
  executeDiscordCommand,
  parseDiscordCommand,
} from "../src/discord-commands.ts";
import { seal } from "../src/secrets.ts";
import { startScheduled } from "./scheduled-start.ts";

const f = await enterpriseFixture("credits-first");
Object.assign(process.env, {
  LUX_RUNTIME: "hosted",
  LUX_HOSTED_ANTHROPIC_API_KEY: "sk-ant-offline-test",
});
for (const name of [
  "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
  "CLERK_WEBHOOK_SIGNING_SECRET",
])
  process.env[name] ||= "offline-test";
publicGithub({ "northwind/invoices": ["main", "next", "stable"] });
const transport = globalThis.fetch;
let providerRequests = 0;
// Lux may ask Anthropic whether its key and model work. Session work is refused,
// so a run can hold credits here but never does paid work.
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.hostname !== "api.anthropic.com") return transport(input, init);
  providerRequests++;
  if (request.method === "GET" && url.pathname.startsWith("/v1/models/"))
    return Response.json({
      id: url.pathname.split("/").at(-1),
      type: "model",
      display_name: "Claude",
      created_at: "2026-01-01T00:00:00Z",
    });
  if (request.method === "GET" && url.pathname === "/v1/sessions")
    return Response.json({ data: [], next_page: null });
  return Response.json(
    { type: "error", error: { type: "api_error", message: "Offline test" } },
    { status: 503 },
  );
};
const app = await enterpriseBrowser(f, "credits-first");
const SONNET = "claude-sonnet-5-5";
const REPOSITORY = "https://github.com/northwind/invoices";
const person = () => `user_person_${randomUUID().slice(0, 8)}`;

const saveKey = (owner: string, provider: "openai" | "anthropic" | "google") =>
  provider === "openai"
    ? f.pool.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [owner, seal("sk-offline-test", `${owner}:openai`)],
      )
    : f.pool.query(
        "INSERT INTO lux_provider_keys(owner,provider,value,validated) VALUES($1,$2,$3,true)",
        [owner, provider, seal("key-offline-test", `${owner}:${provider}`)],
      );
async function dropKeys(owner: string) {
  await f.pool.query("DELETE FROM lux_openai_keys WHERE owner=$1", [owner]);
  await f.pool.query("DELETE FROM lux_provider_keys WHERE owner=$1", [owner]);
}
const setBalance = (owner: string, cents: number) =>
  f.pool.query(
    `INSERT INTO lux_prepaid_accounts(owner,stripe_customer_id,metronome_customer_id,metronome_contract_id,available_usd_micros)
     VALUES($1,$2,$3,$4,$5) ON CONFLICT(owner) DO UPDATE SET available_usd_micros=EXCLUDED.available_usd_micros`,
    [owner, `cus_${randomUUID()}`, randomUUID(), randomUUID(), cents * 10000],
  );
const balance = async (owner: string) =>
  Number(
    (
      await f.pool.query(
        "SELECT available_usd_micros FROM lux_prepaid_accounts WHERE owner=$1",
        [owner],
      )
    ).rows[0].available_usd_micros,
  ) / 10000;
const agentRow = async (owner: string, id: string) =>
  (
    await f.pool.query(
      "SELECT data FROM lux_records WHERE owner=$1 AND kind='agent' AND id=$2",
      [owner, id],
    )
  ).rows[0].data;
const makeDue = (owner: string, ...ids: string[]) =>
  f.pool.query(
    "UPDATE lux_records SET data=data || jsonb_build_object('nextRunAt',$3::bigint) WHERE owner=$1 AND id=ANY($2)",
    [owner, ids, Date.now() - 1000],
  );
/** What the dispatcher does when a schedule is due. */
async function due(
  owner: string,
  id: string,
  ready: Promise<unknown> = makeDue(owner, id),
) {
  await ready;
  await startScheduled(new PostgresStore(owner), id);
  const runs = await f.pool.query(
    "SELECT data FROM lux_records WHERE owner=$1 AND kind='run' AND data->>'agentId'=$2",
    [owner, id],
  );
  const holds = await f.pool.query(
    "SELECT reserved_usd_micros FROM lux_prepaid_reservations WHERE owner=$1",
    [owner],
  );
  return {
    agent: await agentRow(owner, id),
    runs: runs.rows.map((row) => row.data),
    holds: holds.rows.map((row) => Number(row.reserved_usd_micros) / 10000),
  };
}
const sideways = (page: Page) =>
  page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
const setup = (agent: object = {}) => ({
  project: { origin: REPOSITORY },
  reuseProject: true,
  agent,
});
const daily = {
  cronExpression: "30 7 * * *",
  scheduleWindow: {
    days: [0, 1, 2, 3, 4, 5, 6],
    start: "00:00",
    end: "24:00",
    maxRunsPerMonth: 31,
  },
};

try {
  // Which model a new agent gets, and what the dashboard and API say it is.
  for (const [label, keys, expected] of [
    ["no key", [], SONNET],
    ["an OpenAI key", ["openai"], undefined],
    ["only an Anthropic key", ["anthropic"], SONNET],
    ["only a Google key", ["google"], "gemini-4-carbon"],
    ["OpenAI and Anthropic keys", ["openai", "anthropic"], undefined],
  ] as const) {
    const user = person();
    for (const provider of keys) await saveKey(`clerk:${user}`, provider);
    const made = await f.call(user, "/setup", "POST", setup());
    assert.equal(made.status, 201, label);
    assert.equal(made.data.agent.model, expected, label);
    const shown = expected ?? "gpt-6.2-sol";
    const state = await f.call(user, "/state");
    assert.equal(state.data.defaultModel, shown, label);
    const models = await f.call(user, "/models");
    assert.equal(models.data.defaultModel, shown, label);
  }
  {
    // A default model that someone chose always wins.
    const user = person();
    await saveKey(`clerk:${user}`, "openai");
    await f.call(user, "/account/launch-defaults", "PATCH", {
      model: "gpt-6-luna",
    });
    const made = await f.call(user, "/setup", "POST", setup());
    assert.equal(made.data.agent.model, "gpt-6-luna");
  }
  {
    // A server without credits keeps the old default.
    delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
    const made = await f.call(person(), "/setup", "POST", setup());
    assert.equal(made.data.agent.model, undefined);
    // Everyone needs a key there, so an agent can come before the key.
    for (const model of ["gpt-6-luna", "gemini-4-carbon"])
      assert.equal(
        (await f.call(person(), "/setup", "POST", setup({ model }))).status,
        201,
      );
    process.env.LUX_HOSTED_ANTHROPIC_API_KEY = "sk-ant-offline-test";
  }

  // A provider that credits can't pay for needs a saved key first.
  for (const [provider, model, needs] of [
    ["openai", "gpt-6-luna", /GPT-6 Luna needs an OpenAI key/],
    ["google", "gemini-4-carbon", /Gemini 4 Carbon needs a Google key/],
  ] as const) {
    const user = person();
    const owner = `clerk:${user}`;
    const made = await f.call(user, "/setup", "POST", setup());
    const { id, projectId, task } = made.data.agent;
    const refused = async () => {
      for (const [path, method, body] of [
        ["/setup", "POST", setup({ model })],
        ["/agents", "POST", { projectId, name: "Second", task, model }],
        [`/agents/${id}`, "PATCH", { model }],
        [`/agents/${id}/copy`, "POST", { model }],
        ["/account/launch-defaults", "PATCH", { model }],
        ["/account/launch-defaults", "PUT", { model }],
        [
          "/account/launch-defaults",
          "PATCH",
          { model, applyToExistingAgents: true },
        ],
      ] as const) {
        const response = await f.call(user, path, method, body);
        assert.equal(response.status, 409, `${method} ${path} ${model}`);
        assert.match(response.data.error, needs);
        assert.match(response.data.error, /Lux credits/);
      }
    };
    await refused();
    // Nothing was saved along the way.
    assert.equal((await agentRow(owner, id)).model, SONNET);
    assert.equal((await f.call(user, "/models")).data.defaultModel, SONNET);
    assert.equal((await f.call(user, "/state")).data.agents.length, 1);
    // A key for another provider doesn't help.
    await saveKey(owner, provider === "openai" ? "google" : "openai");
    await refused();
    await saveKey(owner, provider);
    const moved = await f.call(user, `/agents/${id}`, "PATCH", { model });
    assert.equal(moved.status, 200);
    // An agent whose key is gone can still be changed, but not copied.
    await dropKeys(owner);
    const renamed = await f.call(user, `/agents/${id}`, "PATCH", {
      name: "Renamed",
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.data.model, model);
    const copied = await f.call(user, `/agents/${id}/copy`, "POST", {});
    assert.equal(copied.status, 409);
    assert.match(copied.data.error, needs);
  }

  // Saving and running a schedule.
  {
    const user = person();
    const owner = `clerk:${user}`;
    const made = await f.call(
      user,
      "/setup",
      "POST",
      setup({ ...daily, maxCostCents: 250 }),
    );
    const { id } = made.data.agent;
    await setBalance(owner, 1000);
    // Nobody chose credits, so this schedule must not spend them.
    let result = await due(owner, id);
    assert.equal(result.runs.length, 0);
    assert.equal(
      result.agent.lastScheduleSkipReason,
      "Scheduled runs need your own AI key.",
    );
    assert.equal(await balance(owner), 1000);

    const chosen = await f.call(user, `/agents/${id}`, "PATCH", {
      schedulePaymentMethod: "prepaid",
    });
    assert.equal(chosen.status, 200);
    // Too little: skipped, with no run and no hold, and it stays scheduled.
    await setBalance(owner, 249);
    const before = providerRequests;
    result = await due(owner, id);
    assert.equal(providerRequests, before);
    assert.equal(result.runs.length, 0);
    assert.deepEqual(result.holds, []);
    assert.equal(
      result.agent.lastScheduleSkipReason,
      "Not enough Lux credits.",
    );
    assert.equal(result.agent.cronExpression, daily.cronExpression);
    assert(result.agent.nextRunAt > Date.now());
    assert.equal(await balance(owner), 249);
    // Exactly enough: one run, and its whole limit is held first.
    await setBalance(owner, 250);
    result = await due(owner, id);
    assert.equal(result.runs.length, 1);
    assert(providerRequests > before);
    assert.equal(result.runs[0].billing.mode, "prepaid");
    assert.equal(result.runs[0].model, SONNET);
    assert.deepEqual(result.holds, [250]);
    assert.equal(await balance(owner), 0);
  }
  {
    const user = person();
    const made = await f.call(
      user,
      "/setup",
      "POST",
      setup({ ...daily, schedulePaymentMethod: "prepaid" }),
    );
    assert.equal(made.status, 201);
    const { id } = made.data.agent;
    await saveKey(`clerk:${user}`, "openai");
    // Credits can't pay for GPT, so the schedule can't be saved with both.
    for (const response of [
      await f.call(user, `/agents/${id}`, "PATCH", { model: "gpt-6-luna" }),
      await f.call(
        user,
        "/setup",
        "POST",
        setup({
          ...daily,
          model: "gpt-6-luna",
          schedulePaymentMethod: "prepaid",
        }),
      ),
    ]) {
      assert.equal(response.status, 409);
      assert.match(response.data.error, /Lux credits run Anthropic models/);
    }
    // Turning off credits on the server leaves compatible schedules intact.
    delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
    const owner = `clerk:${user}`;
    const bulk = await f.call(user, "/account/launch-defaults", "PATCH", {
      model: "claude-opus-5-5",
      applyToExistingAgents: true,
    });
    assert.equal(bulk.status, 200);
    const changed = await agentRow(owner, id);
    assert.equal(changed.model, "claude-opus-5-5");
    assert.equal(changed.schedulePaymentMethod, "prepaid");
    const { page, context } = await app.page(user, owner, 1440, "dark");
    await page.goto(`${process.env.APP_ORIGIN}/#agent/${id}`);
    await page
      .getByRole("button", { name: "Edit agent settings", exact: true })
      .click();
    const editor = page.locator("#editor");
    await nameAgent(page, "Daily review");
    await editor.getByRole("button", { name: "Save settings" }).click();
    await editor.waitFor({ state: "hidden" });
    const renamed = await agentRow(owner, id);
    assert.equal(renamed.name, "Daily review");
    assert.equal(renamed.schedulePaymentMethod, "prepaid");
    await context.close();
    process.env.LUX_HOSTED_ANTHROPIC_API_KEY = "sk-ant-offline-test";
    const change = {
      model: "gpt-6-luna",
      applyToExistingAgents: true,
    };
    const review = await f.call(
      user,
      "/account/launch-defaults",
      "PATCH",
      change,
    );
    assert.equal(review.status, 409);
    assert.equal(review.data.schedules[0].name, renamed.name);
    assert.deepEqual(await agentRow(owner, id), renamed);
    const all = await f.call(user, "/account/launch-defaults", "PATCH", {
      ...change,
      confirmScheduleChanges: review.data.revision,
    });
    assert.equal(all.status, 200);
    const saved = await agentRow(`clerk:${user}`, id);
    assert.equal(saved.model, "gpt-6-luna");
    assert.equal(saved.schedulePaymentMethod, "customer_key");
  }

  {
    // Two schedules share a balance that covers one start.
    const user = person();
    const owner = `clerk:${user}`;
    const store = new PostgresStore(owner);
    const create = async (name: string, branch: string) => {
      const made = await f.call(
        user,
        "/setup",
        "POST",
        setup({
          name,
          branch,
          intervalMinutes: 60,
          maxCostCents: 250,
          schedulePaymentMethod: "prepaid",
        }),
      );
      assert.equal(made.status, 201);
      return made.data.agent.id as string;
    };
    const first = await create("First", "main");
    const second = await create("Second", "next");
    await setBalance(owner, 250);
    const ready = makeDue(owner, first, second);
    const results = await Promise.all([
      due(owner, first, ready),
      due(owner, second, ready),
    ]);
    const runs = results.flatMap((result) => result.runs);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].scheduled, true);
    assert.equal(runs[0].billing.mode, "prepaid");
    const skipped = results.find((result) => !result.runs.length)!;
    assert.equal(skipped.agent.skippedScheduledRuns, 1);
    assert.equal(
      skipped.agent.lastScheduleSkipReason,
      "Not enough Lux credits.",
    );
    assert.deepEqual(skipped.holds, [250]);
    assert.equal(await balance(owner), 0);

    // A dollar of simulated usage plus markup leaves $1.20 of the hold.
    const session = randomUUID();
    const run = await store.update("run", runs[0].id, {
      state: "completed",
      completedAt: new Date().toISOString(),
    });
    await store.query(
      "INSERT INTO lux_sessions(owner,run_id,session_id,closed,attempt_id,phase) VALUES($1,$2,$3,true,$4,'explore')",
      [owner, run.id, session, run.sessionAttempt],
    );
    await store.query(
      "INSERT INTO lux_model_usage(owner,run_id,session_id,turn_id,phase,model,state,estimated_usd_micros) VALUES($1,$2,$3,'__session__','explore',$4,'estimated',1000000)",
      [owner, run.id, session, run.model],
    );
    await settleReservation(store, run.id, run.sessionAttempt!);
    for (let attempt = 0; attempt < 2; attempt++) {
      await settlePrepaid(store, run);
      assert.equal(await balance(owner), 120);
      const charges = await store.query(
        "SELECT event FROM lux_metronome_usage_events WHERE owner=$1 AND run_id=$2",
        [owner, run.id],
      );
      assert.equal(charges.rowCount, 1);
      assert.equal(
        charges.rows[0].event.properties.charged_usd_micros,
        1300000,
      );
    }
  }
  {
    // The balance runs out while another agent is reading the default branch.
    const user = person();
    const owner = `clerk:${user}`;
    const store = new PostgresStore(owner);
    const first = await f.call(
      user,
      "/setup",
      "POST",
      setup({ branch: "main" }),
    );
    assert.equal(first.status, 201);
    const run = await new Runner(store).startRun(first.data.agent.id);
    const scheduled = await f.call(
      user,
      "/setup",
      "POST",
      setup({
        intervalMinutes: 60,
        maxCostCents: 250,
        schedulePaymentMethod: "prepaid",
      }),
    );
    assert.equal(scheduled.status, 201);
    const { id } = scheduled.data.agent;
    await setBalance(owner, 250);
    const waiting = await due(owner, id);
    assert.ok(waiting.agent.scheduleWaitingSince);
    assert.equal(waiting.agent.skippedScheduledRuns, undefined);
    assert.equal(waiting.runs.length, 0);
    assert.deepEqual(waiting.holds, []);
    assert.equal(await balance(owner), 250);
    await setBalance(owner, 0);
    await store.update("run", run.id, { state: "completed" });
    const skipped = await due(owner, id);
    assert.equal(skipped.agent.scheduleWaitingSince, undefined);
    assert.equal(skipped.agent.skippedScheduledRuns, 1);
    assert.equal(
      skipped.agent.lastScheduleSkipReason,
      "Not enough Lux credits.",
    );
    assert.equal(skipped.runs.length, 0);
    assert.deepEqual(skipped.holds, []);
    assert.equal(await balance(owner), 0);
    assert.equal(
      (
        await store.query(
          "SELECT 1 FROM lux_metronome_usage_events WHERE owner=$1",
          [owner],
        )
      ).rowCount,
      0,
    );
  }
  {
    // A full workspace skips this time. Only the next start takes a hold.
    const user = person();
    const owner = `clerk:${user}`;
    const store = new PostgresStore(owner);
    const runner = new Runner(store);
    const occupied = [];
    for (const branch of ["next", "stable"]) {
      const made = await f.call(
        user,
        "/setup",
        "POST",
        setup({ name: branch, branch, mode: "vanilla" }),
      );
      assert.equal(made.status, 201);
      occupied.push(await runner.startRun(made.data.agent.id));
    }
    const scheduled = await f.call(
      user,
      "/setup",
      "POST",
      setup({
        intervalMinutes: 60,
        maxCostCents: 250,
        schedulePaymentMethod: "prepaid",
      }),
    );
    const { id } = scheduled.data.agent;
    await setBalance(owner, 250);
    // Ten seconds remain in the hour, less than the next retry interval.
    await store.update("agent", id, {
      scheduleWaitingSince: Date.now() - (60 * 60 - 10) * 1000,
    });
    const skipped = await due(owner, id);
    assert.equal(
      skipped.agent.lastScheduleSkipReason,
      "No run slot opened in time.",
    );
    assert.equal(skipped.runs.length, 0);
    assert.deepEqual(skipped.holds, []);
    assert.equal(await balance(owner), 250);
    await store.update("run", occupied[0]!.id, { state: "completed" });
    const started = await due(owner, id);
    assert.equal(started.runs.length, 1);
    assert.deepEqual(started.holds, [250]);
    assert.equal(await balance(owner), 0);
  }
  {
    const admin = person();
    const owner = (
      await f.call(admin, "/workspaces", "POST", { name: "Northwind" })
    ).data.owner;
    const made = await f.call(
      admin,
      "/setup",
      "POST",
      setup({ ...daily, schedulePaymentMethod: "prepaid" }),
      owner,
    );
    await setBalance(owner, 1000);
    const { revision, ...policy } = (
      await f.call(admin, "/workspace/policy", "GET", undefined, owner)
    ).data;
    const restricted = await f.call(
      admin,
      "/workspace/policy",
      "PUT",
      {
        ...policy,
        expectedRevision: revision,
        spendingRoles: ["admin", "billing"],
      },
      owner,
    );
    assert.equal(restricted.status, 200);
    const skipped = await due(owner, made.data.agent.id);
    assert.match(skipped.agent.lastScheduleSkipReason, /authorize spending/);
    assert.equal(skipped.runs.length, 0);
    assert.deepEqual(skipped.holds, []);
    assert.equal(await balance(owner), 1000);
  }
  for (const channel of ["MCP", "Discord"]) {
    const user = person();
    const owner = `clerk:${user}`;
    const made = await f.call(
      user,
      "/setup",
      "POST",
      setup({ ...daily, schedulePaymentMethod: "customer_key" }),
    );
    const { id } = made.data.agent;
    for (const allowed of [false, true]) {
      const access = {
        owner,
        id: channel === "Discord" ? "chat:discord:fixture" : "fixture",
        scopes: allowed ? ["read", "write", "run"] : ["read", "write"],
      };
      const change = { schedulePaymentMethod: "prepaid" };
      if (channel === "MCP") {
        const result = await callCustomerTool(
          "lux_patch_agents_by_id",
          { id, body: change, idempotencyKey: randomUUID() },
          access,
        );
        assert.equal(Boolean(result.isError), !allowed, JSON.stringify(result));
        if (!allowed)
          assert.match(JSON.stringify(result.content), /run permission/);
      } else {
        const save = executeDiscordCommand(
          {
            origin: process.env.APP_ORIGIN!,
            async request<T>(path: string, method = "GET", body?: unknown) {
              const result = await f.call(
                user,
                path,
                method,
                body,
                undefined,
                access,
              );
              if (result.status !== 200) throw new Error(result.data.error);
              return result.data as T;
            },
          },
          parseDiscordCommand(`configure ${id} ${JSON.stringify(change)}`),
          randomUUID(),
        );
        if (allowed) await save;
        else await assert.rejects(save, /run permission/);
      }
      assert.equal(
        (await agentRow(owner, id)).schedulePaymentMethod,
        allowed ? "prepaid" : "customer_key",
        channel,
      );
    }
  }

  // The same journey in the dashboard.
  await Promise.all(
    (testMatrix() === "release"
      ? ([
          ["personal", 1440, "dark"],
          ["company", 390, "light"],
        ] as const)
      : ([
          ["personal", 1440, "dark"],
          ["personal", 390, "dark"],
          ["personal", 390, "light"],
          ["company", 1440, "light"],
          ["company", 390, "dark"],
        ] as const)
    ).map(async ([who, width, scheme]) => {
      const user = person();
      let owner = `clerk:${user}`;
      if (who === "company") {
        const admin = person();
        owner = (
          await f.call(admin, "/workspaces", "POST", { name: "Northwind" })
        ).data.owner;
        const invitation = await f.call(
          admin,
          "/workspace/invitations",
          "POST",
          { email: `${user}@example.test`, role: "operator" },
          owner,
        );
        const joined = await f.call(
          user,
          "/workspace/invitations/accept",
          "POST",
          { token: invitation.data.token },
        );
        assert.equal(joined.status, 200);
      }
      const { context, page } = await app.page(user, owner, width, scheme);
      page.setDefaultTimeout(15_000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const check = async (name: string) => {
        assert.equal(await sideways(page), 0, name);
        const report = await app.audit(
          page,
          `${name}-${who}-${width}-${scheme}`,
        );
        const open = await page.locator(".arc-popover").count();
        assert.deepEqual(
          open ? await insideOpenMenu(page, report.findings) : report.findings,
          [],
          name,
        );
      };
      // A new workspace asks for the repository on its first screen.
      const open = async (first = false) => {
        if (!first) {
          await page.goto(`${process.env.APP_ORIGIN}/#agents`);
          await page.locator("#new-agent").click();
        }
        const picker = first
          ? page.locator(".first-investigation")
          : page.locator("#new-investigation");
        await picker.getByRole("textbox").fill(REPOSITORY);
        await picker.getByRole("button", { name: "Continue" }).click();
        const form = page.locator("#new-investigation");
        await form.getByLabel("Branch").waitFor();
        return form;
      };

      // Start now: Lux asks for credits, never for a key.
      let form = await open(true);
      await form.getByRole("button", { name: "Start investigation" }).click();
      const start = page.locator("#preflight-dialog");
      await start.getByText("Cannot start run").waitFor();
      assert.equal(
        await start.getByLabel("Pay with", { exact: true }).inputValue(),
        "prepaid",
      );
      await start.getByText("You have $0.00.").waitFor();
      assert.equal(
        await page.getByRole("dialog", { name: "AI provider keys" }).count(),
        0,
      );
      assert.equal(
        await start.getByRole("button", { name: "Buy credits" }).count(),
        who === "company" ? 0 : 1,
      );
      await check("start-without-credits");
      await start.getByRole("button", { name: "Cancel" }).click();

      // With credits loaded, the same run is ready.
      await setBalance(owner, 2000);
      await page.reload();
      await page.getByRole("button", { name: "Run now" }).first().click();
      await start.getByText("This run holds $2.50 of your $20.00").waitFor();
      await check("start-with-credits");
      await start.getByRole("button", { name: "Cancel" }).click();

      // On a schedule, credits are chosen in plain sight.
      form = await open();
      await form.getByLabel("Run on", { exact: true }).selectOption("schedule");
      const pay = form.getByLabel("Pay with", { exact: true });
      assert.equal(await pay.inputValue(), "prepaid");
      await form
        .getByText("Lux holds $2.50 before each run")
        .scrollIntoViewIfNeeded();
      assert.equal(
        await form.getByText("Scheduled runs need your own AI key").count(),
        0,
      );
      await check("schedule-form");
      await pay.selectOption("customer_key");
      await form.getByText(/own AI key|add an AI key/).waitFor();
      await pay.selectOption("prepaid");
      const saving = page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/setup") &&
          response.request().method() === "POST",
      );
      await form
        .getByRole("button", { name: "Schedule investigation" })
        .click();
      const { agent } = await (await saving).json();
      assert.equal(agent.schedulePaymentMethod, "prepaid");
      assert.equal(agent.model, SONNET);
      await form.waitFor({ state: "detached" });

      // The credits run out: say so, and offer to buy more to who may.
      await setBalance(owner, 100);
      const { agent: skipped } = await due(owner, agent.id);
      assert.equal(skipped.lastScheduleSkipReason, "Not enough Lux credits.");
      await page.goto("about:blank");
      await page.goto(`${process.env.APP_ORIGIN}/#agent/${agent.id}`);
      const note = page.getByText(
        "The last run was skipped. Not enough Lux credits.",
      );
      await note.scrollIntoViewIfNeeded();
      const buy = page.getByRole("button", { name: "Buy credits" });
      assert.equal(await buy.count(), who === "company" ? 0 : 1);
      assert.equal(await page.getByText("own AI key").count(), 0);
      await check("credits-ran-out");

      // The full settings show the same choice.
      const edit = page.getByRole("button", {
        name: "Edit agent settings",
        exact: true,
      });
      await edit.click();
      const editor = page.locator("#editor");
      await editor.waitFor();
      const schedule = await openAgentSetting(page, "Schedule");
      const editorPay = schedule.getByLabel("Pay with", { exact: true });
      assert.equal(await editorPay.inputValue(), "prepaid");
      await check("settings");
      const saveSettings = editor.getByRole("button", {
        name: "Save settings",
      });
      for (const frequency of ["Off", "Daily"]) {
        await schedule
          .getByRole("group", { name: "How often" })
          .getByRole("button", { name: frequency, exact: true })
          .click();
        if (frequency === "Daily")
          assert.equal(await editorPay.inputValue(), "prepaid");
        await closeAgentSetting(page);
        await saveSettings.click();
        if (frequency === "Daily")
          await page
            .getByRole("button", { name: "Schedule agent", exact: true })
            .click();
        await editor.waitFor({ state: "hidden" });
        const saved = await agentRow(owner, agent.id);
        assert.equal(Boolean(saved.nextRunAt), frequency === "Daily");
        assert.equal(saved.schedulePaymentMethod, "prepaid");
        await edit.click();
        await openAgentSetting(page, "Schedule");
      }
      // A model that nothing pays for can't be saved, and the form says why.
      await closeAgentSetting(page);
      const model = editor.locator("#f-model");
      for (const [id, name, show, needs] of [
        [
          "gemini-4-carbon",
          "Gemini 4 Carbon",
          undefined,
          "Gemini 4 Carbon needs a Google key.",
        ],
        [
          "gpt-6-luna",
          "GPT-6 Luna",
          "Show smaller models",
          "GPT-6 Luna needs an OpenAI key.",
        ],
      ] as const) {
        await chooseAgentModel(page, name, show);
        const note = editor.getByText(needs);
        await note.scrollIntoViewIfNeeded();
        assert.equal(await saveSettings.isDisabled(), true);
        assert.equal(
          await editor.getByRole("button", { name: /^Add .* key$/ }).count(),
          who === "company" ? 0 : 1,
        );
        await check(`model-needs-key-${id}`);
        await editor
          .getByRole("button", { name: "Use Claude with Lux credits" })
          .click();
        assert.equal(
          await model.getAttribute("aria-label"),
          `Model: ${MODELS[SONNET].name}`,
        );
        assert.equal(await note.count(), 0);
        assert.equal(await saveSettings.isDisabled(), false);
      }
      const reopen = async () => {
        await page.goto("about:blank");
        await page.goto(`${process.env.APP_ORIGIN}/#agent/${agent.id}`);
        await page
          .getByRole("button", { name: "Edit agent settings", exact: true })
          .click();
        await editor.waitFor();
      };
      // With a key, moving to GPT moves the schedule to that key.
      await saveKey(owner, "openai");
      await reopen();
      await chooseAgentModel(page, "GPT-6 Luna", "Show smaller models");
      await openAgentSetting(page, "Schedule");
      assert.equal(await editorPay.count(), 0);
      await closeAgentSetting(page);
      const updating = page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/agents/${agent.id}`) &&
          response.request().method() === "PUT",
      );
      await saveSettings.click();
      assert.equal((await updating).status(), 200);
      const moved = await agentRow(owner, agent.id);
      assert.equal(moved.model, "gpt-6-luna");
      assert.equal(moved.schedulePaymentMethod, "customer_key");
      // The suggested cost limit follows the model.
      assert.equal(moved.maxCostCents, suggestedCostCents("gpt-6-luna"));
      const held = `This run holds $${(moved.maxCostCents / 100).toFixed(2)} of your $20.00`;

      // An agent from before, saved without a model, still says GPT.
      await f.pool.query(
        "UPDATE lux_records SET data=data-'model' WHERE owner=$1 AND id=$2",
        [owner, agent.id],
      );
      await dropKeys(owner);
      await reopen();
      assert.equal(
        await model.getAttribute("aria-label"),
        "Model: GPT-6.2 Sol",
      );
      // It was saved before its key went away, so other settings still save.
      assert.equal(await saveSettings.isDisabled(), false);

      // Starting an old agent without its key offers Claude. Switching changes
      // the model only: no run, no hold, and the schedule stays as it was.
      await setBalance(owner, 2000);
      for (const [id, needs] of [
        ["gemini-4-carbon", "Gemini 4 Carbon, which needs a Google key"],
        ["gpt-6.2-sol", "GPT-6.2 Sol, which needs an OpenAI key"],
      ] as const) {
        await f.pool.query(
          "UPDATE lux_records SET data=data || jsonb_build_object('model',$3::text) WHERE owner=$1 AND id=$2",
          [owner, agent.id, id],
        );
        await page.goto("about:blank");
        await page.goto(`${process.env.APP_ORIGIN}/#agent/${agent.id}`);
        await page.getByRole("button", { name: "Run now" }).first().click();
        const offer = page.locator("#switch-model-dialog");
        await offer.getByText(needs).waitFor();
        await offer.getByText("Its schedule won’t use credits").waitFor();
        assert.equal(
          await offer.getByRole("button", { name: /^Add .* key$/ }).count(),
          who === "company" ? 0 : 1,
        );
        await check(`switch-to-claude-${id}`);
        assert.equal((await agentRow(owner, agent.id)).model, id);
        await offer.getByRole("button", { name: "Switch to Claude" }).click();
        await start.getByText(held).waitFor();
        const switched = await agentRow(owner, agent.id);
        assert.equal(switched.model, SONNET);
        assert.equal(switched.schedulePaymentMethod, "customer_key");
        assert.equal(switched.cronExpression, moved.cronExpression);
        assert.equal(await balance(owner), 2000);
        const { rows } = await f.pool.query(
          "SELECT 1 FROM lux_records WHERE owner=$1 AND kind='run'",
          [owner],
        );
        assert.equal(rows.length, 0);
        await start.getByRole("button", { name: "Cancel" }).click();
      }

      // A default model that lost its key can't start a new agent either.
      await f.pool.query(
        `INSERT INTO lux_launch_defaults(owner,settings) VALUES($1,'{"model":"gemini-4-carbon"}')
         ON CONFLICT(owner) DO UPDATE SET settings=EXCLUDED.settings`,
        [owner],
      );
      await page.goto("about:blank");
      form = await open();
      await form.getByLabel("Run on", { exact: true }).selectOption("now");
      const create = form.getByRole("button", { name: "Start investigation" });
      await form.getByText("Gemini 4 Carbon needs a Google key.").waitFor();
      assert.equal(await create.isDisabled(), true);
      await check("new-agent-needs-key");
      await form
        .getByRole("button", { name: "Use Claude with Lux credits" })
        .click();
      const creating = page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/setup") &&
          response.request().method() === "POST",
      );
      await create.click();
      assert.equal((await (await creating).json()).agent.model, SONNET);
      await start.getByText("This run holds $2.50 of your $20.00").waitFor();
      assert.deepEqual(errors, []);
      await context.close();
    }),
  );
  console.log("Credits first checks passed.");
} finally {
  await app.close();
  await f.close();
}
