// Check the model shown on existing agents, runs and workspace settings.
// Real dashboard, API handlers and PostgreSQL with an offline provider.
// Evidence: test-results/enterprise/replaced-model-browser/*.png.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { nameAgent } from "./agent-actions.ts";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { seal } from "../src/secrets.ts";
import { releaseCases, releaseShare } from "../scripts/test-cases.mjs";

const f = await enterpriseFixture("replaced-model-browser");
Object.assign(process.env, {
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_offline",
  CLERK_SECRET_KEY: "sk_test_offline",
  CLERK_WEBHOOK_SIGNING_SECRET: "offline",
  VERCEL: "1",
});
const user = `user_replaced_browser_${randomUUID().replaceAll("-", "")}`;
const owner = (await f.call(user, "/workspaces", "POST", { name: "Acme" })).data
  .owner;
const call = (path: string, method = "GET", body?: unknown) =>
  f.call(user, path, method, body, owner);
const project = (await call("/projects", "POST", { origin: "https://a.test" }))
  .data;
const agent = (
  await call("/agents", "POST", {
    projectId: project.id,
    name: "Checkout tests",
    model: "gemini-4-argon",
    maxMinutes: 5,
    maxCostCents: 100,
  })
).data;
// Google answers only the checks made before a run starts.
await f.pool.query(
  "INSERT INTO lux_provider_keys(owner,provider,value,validated) VALUES($1,'google',$2,true)",
  [owner, seal("google-offline", `${owner}:google`)],
);
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.hostname !== "generativelanguage.googleapis.com")
    return realFetch(input, init);
  assert.equal(request.method, "GET", "A test must not start paid work.");
  return url.pathname.endsWith("/models/gemini-4-argon")
    ? Response.json({ error: { status: "NOT_FOUND" } }, { status: 404 })
    : Response.json({ environments: [] });
};
const { revision: _revision, ...rules } = (await call("/workspace/policy"))
  .data;
const policy = await call("/workspace/policy", "PUT", {
  ...rules,
  models: [
    "gemini-4-argon",
    "gemini-4-carbon",
    "gemini-4-neon",
    "gemini-4-hydrogen",
  ],
  expectedRevision: _revision,
});
assert.equal(policy.status, 200, JSON.stringify(policy.data));
const app = await enterpriseBrowser(f, "replaced-model");
try {
  const member = `user_member_${randomUUID().replaceAll("-", "")}`;
  await f.pool.query(
    "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES($1,$2,$3,'operator')",
    [randomUUID(), owner, `clerk:${member}`],
  );
  const personal = (
    await f.call(user, "/projects", "POST", {
      origin: "https://b.test",
    })
  ).data;
  const personalAgent = (
    await f.call(user, "/agents", "POST", {
      projectId: personal.id,
      name: "Checkout tests",
      model: "gemini-4-carbon",
    })
  ).data;
  const agents = [
    [member, owner, agent.id, "company"],
    [user, `clerk:${user}`, personalAgent.id, "personal"],
  ] as const;
  for (const [, workspace, id] of agents)
    await f.pool.query(
      "UPDATE lux_records SET data=data || jsonb_build_object('model','gemini-4-argon'::text) WHERE owner=$1 AND kind='agent' AND id=$2",
      [workspace, id],
    );
  for (const [[actor, workspace, id, label], width] of releaseCases(
    agents,
    [1440, 390, 320],
  )) {
    const { page, context } = await app.page(actor, workspace, width, "light");
    page.setDefaultTimeout(15000);
    await page.goto(new URL(`#agent/${id}`, page.url()).toString());
    const model = page.getByText("Gemini 4 Carbon", { exact: true }).first();
    await model.waitFor();
    assert.equal(await page.getByText(/Argon/).count(), 0);
    await model.evaluate((row) => row.scrollIntoView({ block: "center" }));
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    assert.deepEqual(
      (await app.audit(page, `${label}-${width}-light-agent`)).findings,
      [],
    );
    await context.close();
  }
  for (const width of releaseShare([1440, 390], 0)) {
    const { page, context } = await app.page(user, owner, width, "light");
    page.setDefaultTimeout(15000);
    await app.openSettings(page, width, "Policies");
    await page.getByLabel("Find models").fill("Gemini 4");
    const carbon = page.getByRole("checkbox", { name: "Gemini 4 Carbon" });
    await carbon.waitFor();
    assert.equal(
      await page.getByRole("checkbox", { name: /Argon/ }).count(),
      0,
    );
    await carbon.focus();
    await carbon.evaluate((row) => row.scrollIntoView({ block: "center" }));
    assert(await carbon.isChecked());
    assert.deepEqual(
      (await app.audit(page, `${width}-light-policy`)).findings,
      [],
    );
    await context.close();
  }
  for (const width of releaseShare([1440, 390], 1)) {
    const personalView = await app.page(user, `clerk:${user}`, width, "light");
    const settings = personalView.page;
    settings.setDefaultTimeout(15000);
    await app.openSettings(settings, width, "Workspace settings");
    const control = settings.getByRole("button", { name: /^Default model:/ });
    await control.press("Enter");
    const option = settings
      .locator(".mp-options")
      .getByRole("button", { name: /Gemini 4 Carbon/ });
    await option.waitFor();
    await settings.keyboard.type("Gemini 4 Carbon");
    await option.evaluate((row) => row.scrollIntoView({ block: "center" }));
    assert.equal(
      await settings
        .locator(".mp-options")
        .getByRole("button", { name: /Argon/ })
        .count(),
      0,
    );
    // Capture the popup before auditing. Contrast checks scroll each label
    // into view, which moves other options under the measurement point.
    await settings.screenshot({
      path: `${app.output}/${width}-light-models.png`,
    });
    await settings.keyboard.press("Escape");
    await option.waitFor({ state: "hidden" });
    assert.deepEqual(
      (await app.audit(settings, `${width}-light-settings`)).findings,
      [],
    );
    await personalView.context.close();
  }
  const { page, context } = await app.page(user, owner, 1440, "dark");
  page.setDefaultTimeout(15000);
  await page.goto(new URL(`#agent/${agent.id}`, page.url()).toString());
  await page.getByRole("button", { name: "Edit agent settings" }).click();
  const model = page.locator("#f-model");
  await model.waitFor();
  assert.equal(await model.innerText(), "Gemini 4 Carbon");
  await model.click();
  const menu = page.getByRole("menu");
  await menu.getByRole("menuitem", { name: "Show smaller models" }).click();
  assert(!(await menu.innerText()).includes("Argon"));
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  assert.deepEqual((await app.audit(page, "1440-dark-form")).findings, []);
  await nameAgent(page, "Checkout");
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  const saved = (await call(`/agents/${agent.id}`)).data;
  assert.equal(saved.name, "Checkout");
  assert.equal(saved.model, "gemini-4-carbon");
  await context.close();

  // The run names the model Google runs.
  const run = await call(`/agents/${agent.id}/runs`, "POST", {});
  assert.equal(run.status, 201, JSON.stringify(run.data));
  for (const [width, theme] of [
    [1440, "dark"],
    [390, "light"],
  ] as const) {
    const view = await app.page(user, owner, width, theme);
    await view.page.goto(
      new URL(`#run/${run.data.id}`, view.page.url()).toString(),
    );
    await view.page.getByRole("button", { name: "Run details" }).click();
    const model = view.page.getByText("Gemini 4 Carbon", { exact: true });
    await model.first().waitFor({ timeout: 15000 });
    assert.equal(await view.page.getByText("gemini-4-argon").count(), 0);
    await model
      .first()
      .evaluate((row) => row.scrollIntoView({ block: "center" }));
    assert.deepEqual(
      (await app.audit(view.page, `${width}-${theme}-run`)).findings,
      [],
    );
    await view.context.close();
  }
  // An old, completed run still shows the model in its export.
  await f.pool.query(
    "UPDATE lux_records SET data=data || jsonb_build_object('model','gemini-4-argon'::text,'state','completed'::text,'completedAt',now()) WHERE owner=$1 AND kind='run' AND id=$2",
    [owner, run.data.id],
  );
  const history = await app.page(user, owner, 1440, "light");
  await history.page.goto(
    new URL(`#run/${run.data.id}`, history.page.url()).toString(),
  );
  await history.page.getByRole("button", { name: "Run details" }).click();
  await history.page
    .getByText("gemini-4-argon", { exact: true })
    .first()
    .waitFor({ timeout: 15000 });
  assert.equal(
    await history.page.getByText("Gemini 4 Carbon", { exact: true }).count(),
    0,
  );
  await history.context.close();
} finally {
  globalThis.fetch = realFetch;
  await app.close();
  await f.close();
}
