import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Page } from "playwright";
import { MODEL } from "../src/domain.ts";
import { seal } from "../src/secrets.ts";
import {
  account,
  adminFixture,
  clerkState,
  openReady,
  type Account,
} from "./admin-fixture.ts";
// Real Next production server, Clerk session check, PostgreSQL and Chromium.
// Local servers stand in for Clerk and Stripe.
// Failures, written before the code:
// - The number shown isn't the one enforced: a saved limit doesn't stop or free
//   a run, the server setting wins over it, or the page and preflight disagree.
// - Wrong change: changing one limit resets another; dollars are saved as
//   cents; zero, a fraction of a cent or a huge limit is accepted.
// - More access than given: a customer reads or changes limits; a viewer
//   changes one; an agent changes limits, sign-in or billing without approval,
//   or its approval names the wrong amount.
// - Silence: a limit fills up and /admin still says all is well.
// - Wrong account: a change lands on another account or company; a raised limit
//   has no effect because the customer's own lower limit stays; the list leaves
//   out a company that hasn't run anything; an agent reads customers' names.
// - An approval that misleads: it names an account only by its ID, hides what is
//   spent now, says "Raise" for a lower limit or for one that stays in place, or
//   gives the agent the address and spending that it shows the owner.
// - No record of who changed what, or a change that did nothing is recorded.
const gavin = account("Gavin");
const viewer = account("Viewer");
const ana = account("Ana");
const stranger = account("Stranger");

const customers = new Map<string, unknown>();
const stripe = createServer((request, response) => {
  const id = request.url!.match(/^\/v1\/customers\/(\w+)$/)?.[1];
  const customer = id && customers.get(id);
  response.writeHead(customer ? 200 : 404, {
    "content-type": "application/json",
  });
  response.end(JSON.stringify(customer || { error: { message: "missing" } }));
});
await new Promise<void>((resolve) => stripe.listen(0, "127.0.0.1", resolve));

const fixture = await adminFixture("admin-limits", [gavin], {
  // Only a start. A limit saved in /admin wins over it.
  LUX_MONTHLY_CENTS: "90000",
  LUX_HOSTED_ANTHROPIC_API_KEY: "sk-ant-offline",
  STRIPE_SECRET_KEY: "sk_test_offline",
  LUX_TEST_STRIPE_ORIGIN: `http://127.0.0.1:${(stripe.address() as AddressInfo).port}`,
});
const {
  output,
  checks,
  check,
  origin,
  pool,
  call,
  expect,
  signedIn,
  audit,
  auditApproval,
  errors,
} = fixture;
const clients: Client[] = [];
try {
  const limits = async (user = gavin) => {
    const { status, body } = await call(user, "GET", "/operator/limits");
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };
  const setLimits = (user: Account, change: Record<string, unknown>) =>
    call(user, "PUT", "/operator/limits", { reason: "Launch week", ...change });
  const button = (page: Page, name: string) =>
    page.getByRole("button", { name, exact: true });
  const open = async (page: Page, path: string, heading: string) => {
    await openReady(page, `${origin}${path}`);
    await page
      .getByRole("heading", { name: heading, exact: true })
      .waitFor({ timeout: 15000 });
  };
  const save = async (page: Page, name: string, reason: string) => {
    await page.getByLabel("Reason", { exact: true }).fill(reason);
    await page
      .getByRole("dialog")
      .getByRole("button", { name, exact: true })
      .click();
    await page.getByRole("dialog").waitFor({ state: "detached" });
  };
  const spend = (owner: string, cents: number) =>
    pool.query(
      `INSERT INTO lux_usage(owner,month,cents) VALUES($1,date_trunc('month',now() AT TIME ZONE 'UTC')::date,$2)
       ON CONFLICT(owner,month) DO UPDATE SET cents=$2`,
      [owner, cents],
    );

  // 1. Limits start from the server setting and defaults. Customers get nothing.
  const start = await limits();
  assert.deepEqual(
    [
      start.limits.concurrentRuns,
      start.limits.monthlyCents,
      start.limits.dailyCreditCents,
    ],
    [
      { limit: 5, used: 0 },
      { limit: 90000, used: 0 },
      { limit: 5000, used: 0 },
    ],
  );
  assert.deepEqual([start.warnings, start.changes], [[], []]);
  await expect(call(stranger, "GET", "/operator/limits"), 403);
  await expect(setLimits(stranger, { concurrentRuns: 50 }), 403);
  check("Limits start from the server setting; customers can't read them");

  // 2. Values that can't be meant are refused.
  for (const change of [
    {},
    { concurrentRuns: 0 },
    { concurrentRuns: 101 },
    { monthlyCents: 10.5 },
    { monthlyCents: -1 },
    { dailyCreditCents: 1e12 },
    { monthlyCents: 100, reason: " " },
    { monthlyCents: 100, unknown: 1 },
  ])
    await expect(setLimits(gavin, change), 400);
  assert.deepEqual((await limits()).changes, []);
  check("Zero, fractions, huge values and a missing reason are refused");

  // 3. An owner changes one limit on the page. The others stay.
  const page = await signedIn(gavin);
  await open(page, "/admin/limits", "Limits for all accounts");
  await audit(page, "limits");
  await button(page, "Change Spending each month").click();
  await page.getByLabel("Limit (USD)", { exact: true }).fill("1500.50");
  await audit(page, "limit-dialog");
  await save(page, "Change limit", "More customers this month");
  await page.getByText("$0.00 of $1,500.50").waitFor();
  await page.getByText("Spending each month: $900.00 to $1,500.50").waitFor();
  await page
    .getByText(/More customers this month · gavin@example\.test/)
    .waitFor();
  const changed = await limits();
  assert.equal(changed.limits.monthlyCents.limit, 150050);
  assert.equal(changed.limits.concurrentRuns.limit, 5);
  assert.equal(changed.limits.dailyCreditCents.limit, 5000);
  assert.equal((await setLimits(gavin, { monthlyCents: 150050 })).status, 200);
  assert.equal((await limits()).changes.length, 1);
  check("One limit changes on the page and wins over the server setting");

  // 4. The limits shown are the ones that start and stop runs.
  const project = (
    await call(ana, "POST", "/projects", {
      name: "Shop",
      origin: "https://staging.example.test",
      environment: "staging",
    })
  ).body;
  await pool.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
    [
      `clerk:${ana.id}`,
      seal("sk-test-browser-openai", `clerk:${ana.id}:openai`),
    ],
  );
  const agents: { id: string }[] = [];
  for (const name of ["One", "Two"]) {
    const { status, body } = await call(ana, "POST", "/agents", {
      name,
      projectId: project.id,
      model: MODEL,
      goal: "Check the cart",
      startUrl: "https://staging.example.test",
      minutes: 10,
      maxMinutes: 10,
      maxActions: 100,
      maxCostCents: 500,
      intervalMinutes: 0,
    });
    assert(status < 300, JSON.stringify(body));
    agents.push(body);
  }
  const run = (agent: { id: string }) =>
    call(
      ana,
      "POST",
      `/agents/${agent.id}/runs`,
      {},
      {
        "idempotency-key": randomUUID(),
      },
    );
  const capacity = async (agent: { id: string }) => {
    const { body } = await call(
      ana,
      "POST",
      `/agents/${agent.id}/preflight`,
      {},
    );
    return body.checks.find(
      (item: { label: string }) => item.label === "Platform capacity",
    );
  };
  await spend("__platform__", 149600);
  assert.deepEqual(await capacity(agents[0]!), {
    label: "Platform capacity",
    status: "fail",
    detail:
      "Lux has reached its spending limit for this month, so this run can't start.",
  });
  await expect(run(agents[0]!), 429, /platform has reached its monthly/);
  assert.equal((await setLimits(gavin, { monthlyCents: 160000 })).status, 200);
  assert.equal((await capacity(agents[0]!)).status, "pass");
  const first = await run(agents[0]!);
  assert(first.status < 300, JSON.stringify(first.body));
  // The run in progress holds its whole cost limit.
  assert.equal((await limits()).limits.monthlyCents.used, 150100);
  assert.equal((await limits()).limits.concurrentRuns.used, 1);
  assert.equal((await setLimits(gavin, { concurrentRuns: 1 })).status, 200);
  assert.equal((await capacity(agents[1]!)).status, "warning");
  const waits = await run(agents[1]!);
  assert(
    waits.status === 429 || waits.body.queuedStart || waits.status === 202,
    JSON.stringify(waits),
  );
  assert.equal((await limits()).limits.concurrentRuns.used, 1);
  check("A saved limit stops the next run, and raising it lets the run start");

  // 5. A limit that is close or full shows on the page and in the overview.
  const status = async () => {
    // The overview is shared for a while, so ask for another period each time.
    const periods = ["1h", "24h", "7d"];
    const { body } = await call(
      gavin,
      "GET",
      `/operator/overview?window=${periods[overviews++]}`,
    );
    return [body.status.headline, ...body.status.details] as string[];
  };
  let overviews = 0;
  const close =
    "$1,501.00 of the $1,600.00 monthly limit for all accounts is used.";
  const places = "1 of 1 hosted runs are in progress, so new runs wait.";
  assert.deepEqual((await limits()).warnings, [close, places]);
  const early = await status();
  assert(early.includes(close) && early.includes(places), early.join("\n"));
  await spend("__platform__", 160000);
  const full = `No run can start. $1,600.00 of the $1,600.00 monthly limit for all accounts is used.`;
  assert.equal((await status())[0], full);
  await open(page, "/admin/limits", "Limits for all accounts");
  await page.getByText(full, { exact: true }).waitFor();
  await page.getByRole("heading", { name: "Changes", level: 2 }).waitFor();
  await audit(page, "limits-full");
  check("A limit that is close or full shows in the overview and on the page");

  // 6. A viewer sees the limits and accounts, and can't change them.
  assert.equal(
    (
      await call(gavin, "PUT", `/operator/admins/${viewer.id}`, {
        role: "viewer",
        reason: "Support",
        email: viewer.email,
      })
    ).status,
    200,
  );
  const viewerPage = await signedIn(viewer);
  await open(viewerPage, "/admin/limits", "Limits for all accounts");
  assert.equal(await button(viewerPage, "Change Runs at once").count(), 0);
  await expect(setLimits(viewer, { concurrentRuns: 9 }), 403, /Viewers/);
  await open(viewerPage, "/admin/accounts", "Accounts");
  await viewerPage.getByText(ana.email, { exact: true }).waitFor();
  assert.equal(
    await viewerPage.getByRole("button", { name: /^Change limits/ }).count(),
    0,
  );
  check("A viewer sees limits and accounts but can't change them");

  // 7. Changing an account's limits has effect at once, on that account only.
  const company = async (name: string) =>
    (await call(ana, "POST", "/workspaces", { name })).body.owner as string;
  const acme = await company("Acme Trading");
  const other = await company("Other Company");
  const row = (name: string) =>
    page.getByRole("row").filter({
      has: page.getByRole("cell", { name: new RegExp(`^${name}`) }),
    });
  const acmeActions = row("Acme Trading").getByRole("button", {
    name: "Actions for Acme Trading",
    exact: true,
  });
  // The customer chose a lower limit before.
  await pool.query(
    `INSERT INTO lux_limits(owner,concurrent_runs,monthly_cents) VALUES($1,2,10000)
     ON CONFLICT(owner) DO UPDATE SET concurrent_runs=2,monthly_cents=10000`,
    [`clerk:${ana.id}`],
  );
  await open(page, "/admin/accounts", "Accounts");
  // Neither company has run anything yet.
  for (const name of ["Acme Trading", "Other Company"])
    await row(name).getByText("$0.00 of $100.00").waitFor();
  const spending = async (name: string) => {
    const amount = await row(name).locator(".account-budget").innerText();
    await row(name)
      .getByRole("button", {
        name: `${name} spending, ${amount.trim()}`,
        exact: true,
      })
      .waitFor();
  };
  await spending(ana.email);
  await spending("Acme Trading");
  await audit(page, "accounts");
  const types = page.getByRole("group", { name: "Account type" });
  const search = page.getByLabel("Find an account");
  // An intrinsically sized action column used to shift personal rows on phones.
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const tabs = await types.getByRole("button").evaluateAll((items) =>
      items.map((item) => {
        const { left, right } = item.getBoundingClientRect();
        return { left, right };
      }),
    );
    assert.equal(tabs.length, 3);
    assert(tabs[0]!.left >= 0 && tabs[2]!.right <= width);
    for (const [index, tab] of tabs.slice(1).entries())
      assert(tab.left - tabs[index]!.right >= 8);
    if (width < 1024) {
      await search.click();
      await search.pressSequentially("ANA@");
      await types.getByRole("button", { name: "Companies 0" }).waitFor();
      await row(ana.email).waitFor();
      assert.equal(await row("Acme Trading").count(), 0);
      await button(page, "Clear search").click();
      assert.equal(await search.inputValue(), "");
      assert(
        await search.evaluate((field) => field === document.activeElement),
      );
      await row("Acme Trading").waitFor();
    }
    const geometry = await page
      .locator(".account-row:not(.admin-labels)")
      .evaluateAll((rows) =>
        rows.flatMap((row) => {
          const button = row.querySelector("button");
          if (!button) return [];
          const bounds = (element: Element) => {
            const { left, width } = element.getBoundingClientRect();
            return [left, width];
          };
          return [
            {
              button: bounds(button),
              track: bounds(row.querySelector(".account-track")!),
              name: bounds(row.querySelector(".account-identity b")!)[0],
              timestamp: bounds(row.querySelector(".account-time")!)[0],
            },
          ];
        }),
      );
    assert(geometry.length >= 3);
    for (const entry of geometry) {
      assert.deepEqual(entry, geometry[0]);
      if (width < 1024) assert.deepEqual(entry.button, entry.track);
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await types.getByRole("button", { name: /Companies/ }).click();
  await page.getByLabel("Find an account").fill("ANA@");
  await types.getByRole("button", { name: "Companies 0" }).waitFor();
  await types.getByRole("button", { name: "Personal 1" }).click();
  await row(ana.email).waitFor();
  await page.reload();
  await types
    .getByRole("button", { name: /Personal/, pressed: true })
    .waitFor();
  await types.getByRole("button", { name: /All/ }).click();
  check(
    "Account types follow search and persist, with aligned actions at 320, 390 and 1440px",
  );
  await page.getByLabel("Find an account").fill("ANA@");
  assert.equal(await row("Acme").count(), 0);
  await button(page, `Change limits for ${ana.email}`).click();
  await page.getByLabel("Most they can spend each month (USD)").fill("250");
  await page.getByLabel("Most runs at once").fill("4");
  await audit(page, "account-limits");
  await save(page, "Change limits", "Paid plan");
  await row(ana.email).getByText("of $250.00").waitFor();
  await spending(ana.email);
  const own = (await call(ana, "GET", "/account")).body;
  assert.match(JSON.stringify(own), /"monthlyCents":25000/);
  await page.getByLabel("Find an account").fill("");
  await acmeActions.click();
  await page.getByRole("menuitem", { name: "Change limits" }).click();
  await page.getByLabel("Most they can spend each month (USD)").fill("800");
  await save(page, "Change limits", "Contract signed");
  await row("Acme Trading").getByText("$0.00 of $800.00").waitFor();
  await spending("Acme Trading");
  await row("Other Company").getByText("$0.00 of $100.00").waitFor();
  await page.getByLabel("Find an account").fill("nobody@");
  await page.getByText(/No account matches/).waitFor();
  await page.getByLabel("Find an account").fill("");
  check("A raised limit applies at once, to the chosen account only");

  // 8. Company sign-in: connect, and stop requiring it during an outage.
  clerkState.objects.set("/enterprise_connections/ent_fixture", {
    object: "enterprise_connection",
    id: "ent_fixture",
    organization_id: "org_fixture",
    active: true,
    disable_additional_identifications: true,
    authenticatable: true,
    disable_jit_provisioning: true,
    domains: ["example.test"],
    provider: "saml_custom",
    name: "Company sign-in",
  });
  const organization = (owner: string) =>
    clerkState.objects.set("/organizations/org_fixture", {
      object: "organization",
      id: "org_fixture",
      name: "Company",
      private_metadata: { luxWorkspaceOwner: owner },
      public_metadata: {},
    });
  organization(other);
  const signIn = async () => {
    await acmeActions.click();
    await page.getByRole("menuitem", { name: "Company sign-in" }).click();
  };
  await signIn();
  await page.getByLabel("Clerk organization ID").fill(" org_fixture ");
  await page.getByLabel("Clerk enterprise connection ID").fill("ent_fixture");
  await page.getByLabel("Reason", { exact: true }).fill("Customer setup call");
  await button(page, "Connect").click();
  // The Clerk organization belongs to the other company.
  await page
    .getByRole("alert")
    .getByText(/must be bound to this Lux workspace/)
    .waitFor();
  await audit(page, "sign-in-refused");
  organization(acme);
  await button(page, "Connect").click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  const sso = async () =>
    (
      await pool.query(
        "SELECT owner,organization_id,connection_id,required_since FROM lux_workspace_sso",
      )
    ).rows;
  assert.deepEqual(await sso(), [
    {
      owner: acme,
      organization_id: "org_fixture",
      connection_id: "ent_fixture",
      required_since: null,
    },
  ]);
  await pool.query("UPDATE lux_workspace_sso SET required_since=now()");
  await open(page, "/admin/accounts", "Accounts");
  await signIn();
  await page
    .getByRole("heading", { name: "Stop requiring company sign-in" })
    .waitFor();
  await audit(page, "sign-in-stop");
  await save(page, "Stop requiring it", "Identity provider outage");
  assert.equal((await sso())[0]!.required_since, null);
  check("Company sign-in connects to the right company and can be stopped");

  // 9. Billing: only a Stripe customer made for this company.
  customers.set("cus_other", {
    id: "cus_other",
    metadata: { lux_owner: other },
  });
  customers.set("cus_acme", {
    id: "cus_acme",
    metadata: { lux_owner: acme },
    name: "Acme Trading",
    email: "accounts@example.test",
  });
  const billing = async () => {
    await acmeActions.click();
    await page.getByRole("menuitem", { name: "Billing customer" }).click();
  };
  const customer = page.getByLabel("Stripe customer ID");
  await billing();
  await customer.fill("cus_other");
  await page.getByLabel("Reason", { exact: true }).fill("Contract signed");
  await button(page, "Save").click();
  await page
    .getByRole("alert")
    .getByText(/not bound to this workspace/)
    .waitFor();
  await customer.fill("cus_acme");
  await button(page, "Save").click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  const bound = async () =>
    (
      await pool.query(
        "SELECT owner,stripe_customer_id FROM lux_workspace_billing",
      )
    ).rows;
  assert.deepEqual(await bound(), [
    { owner: acme, stripe_customer_id: "cus_acme" },
  ]);
  await page.waitForLoadState("networkidle");
  await billing();
  assert.equal(await customer.inputValue(), "cus_acme");
  await customer.fill("");
  await audit(page, "billing");
  await save(page, "Disconnect", "Contract ended");
  assert.equal((await bound())[0]!.stripe_customer_id, null);
  check("Billing takes only the company's own Stripe customer");

  // 10. An agent needs approval for each of these, and reads no names.
  const made = await call(gavin, "POST", "/tokens", {
    name: "Release helper",
    scopes: ["read", "observe"],
    expiresInDays: 1,
  });
  assert(made.status < 300, JSON.stringify(made.body));
  const mcp = new Client({ name: "limits-fixture", version: "1" });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: {
        headers: { authorization: `Bearer ${made.body.token}` },
      },
    }),
  );
  clients.push(mcp);
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await mcp.callTool({ name, arguments: args });
    const content = result.content as { text?: string }[];
    return JSON.parse(content[0]?.text || "null");
  };
  // Reads of logs and other records share one budget. Used up, it must not
  // stop someone from raising a limit.
  const shared = (count: number) =>
    pool.query(
      `INSERT INTO lux_operational_limits(owner,daily_count,window_count) VALUES('operator-records',$1,0)
       ON CONFLICT(owner) DO UPDATE SET day=CURRENT_DATE,daily_count=$1,window_count=0`,
      [count],
    );
  await shared(2000);
  const readLimits = await tool("lux_get_operator_limits");
  assert.equal(
    readLimits.result?.limits.monthlyCents.limit,
    160000,
    JSON.stringify(readLimits),
  );
  await open(page, "/admin/accounts", "Accounts");
  await shared(0);
  const list = await tool("lux_get_operator_accounts");
  const listed = JSON.stringify(list.result);
  assert(listed.includes(acme) && listed.includes(ana.id), listed);
  assert(!/Acme Trading|ana@example/.test(listed), listed);
  const asks = async (
    name: string,
    body: Record<string, unknown>,
    facts: string[],
    address: Record<string, string> = {},
  ) => {
    const args = {
      ...address,
      body,
      ...(name.startsWith("lux_post") ? { idempotencyKey: randomUUID() } : {}),
    };
    const asked = await tool(name, args);
    assert.equal(asked.status, 403, JSON.stringify(asked));
    assert(asked.result?.approval, `${name}: ${JSON.stringify(asked)}`);
    await openReady(page, asked.result.approval.url);
    for (const fact of facts)
      await page.getByText(fact, { exact: true }).first().waitFor();
    return Object.assign(() => tool(name, args), {
      id: asked.result.approval.id as string,
    });
  };
  const reason = "Agent asked for this";
  const said = `Release helper’s reason: “${reason}”`;
  await asks(
    "lux_put_operator_workspace_allowance",
    { workspace: other, concurrentRuns: 3, monthlyCents: 123400, reason },
    [
      "Change this company’s limits?",
      "Other Company",
      "$100.00 now, $1,234.00 after",
      "2 now, 3 after",
      "Their own monthly limit",
      said,
    ],
  );
  await asks(
    "lux_put_operator_workspace_sso",
    {
      workspace: other,
      organizationId: "org_fixture",
      connectionId: "ent_fixture",
      reason,
    },
    ["Other Company", "org_fixture", "ent_fixture"],
  );
  await asks(
    "lux_post_operator_workspace_sso_recover",
    { workspace: acme, reason },
    ["Acme Trading", "Stop requiring this company’s sign-in?"],
  );
  await asks(
    "lux_put_operator_workspace_billing",
    { workspace: other, customerId: "cus_other", reason },
    ["Other Company", "cus_other"],
  );

  // The owner sees whose limit it is and what they spent. The agent doesn't.
  await call(gavin, "PUT", `/operator/accounts/${ana.id}/allowance`, {
    concurrentRuns: 2,
    monthlyCents: 10000,
    applyToUserLimits: true,
    reason: "Start of the month",
  });
  await spend(`clerk:${ana.id}`, 9640);
  const allowance = (
    change: Record<string, unknown>,
    question: string,
    facts: string[],
  ) =>
    asks(
      "lux_put_operator_accounts_by_user_id_allowance",
      { concurrentRuns: 2, applyToUserLimits: true, reason, ...change },
      [question, ana.email, ...facts],
      { userId: ana.id },
    );
  await allowance({ monthlyCents: 5000 }, "Lower this limit to $50 a month?", [
    "$96.40 of $100 spent this month",
  ]);
  await allowance(
    { monthlyCents: 10000, concurrentRuns: 4 },
    "Raise this limit to 4 runs at once?",
    ["2 now, 4 after"],
  );
  await allowance(
    { monthlyCents: 11000, applyToUserLimits: false },
    "Raise this limit to $110 a month?",
    ["$100.00 now, $110.00 after", "Their own monthly limit", "$100.00"],
  );
  await allowance(
    { monthlyCents: 5000, concurrentRuns: 4 },
    "Change this account’s limits?",
    ["$100.00 now, $50.00 after", "2 now, 4 after"],
  );
  const raise = await allowance(
    { monthlyCents: 11000 },
    "Raise this limit to $110 a month?",
    ["$96.40 of $100 spent this month", said],
  );
  await auditApproval(page, "approval-allowance");
  const read = JSON.stringify(
    await tool("lux_get_approvals_requests_by_id", { id: raise.id }),
  );
  assert(read.includes(ana.id), read);
  assert(!/ana@example|96\.4|9640/.test(read), read);
  await button(page, "Approve").click();
  await page.getByRole("heading", { name: "Approved", exact: true }).waitFor();
  await auditApproval(page, "approval-allowance-approved");
  const raised = await raise();
  assert.equal(raised.status, 200, JSON.stringify(raised));
  assert.equal(raised.result.monthly_cents, 11000);
  check("An approval names the account and its spending to the owner only");

  const again = await asks(
    "lux_put_operator_limits",
    { concurrentRuns: 7, monthlyCents: 200000, reason },
    ["All accounts", "1 now, 7 after", "$1,600.00 now, $2,000.00 after"],
  );
  await auditApproval(page, "approval");
  assert.equal((await limits()).limits.concurrentRuns.limit, 1);
  await page.getByRole("button", { name: /^(Allow|Approve)/ }).click();
  await page
    .getByText(/approved|allowed/i)
    .first()
    .waitFor();
  const done = await again();
  assert.equal(done.status, 200, JSON.stringify(done));
  assert.equal(done.result.limits.concurrentRuns.limit, 7);
  assert.equal(
    (
      await tool("lux_put_operator_limits", {
        body: { concurrentRuns: 8, reason },
      })
    ).status,
    403,
  );
  // Nothing that was only asked for happened.
  assert.equal((await sso()).length, 1);
  assert.equal((await bound()).length, 1);
  check("An agent needs approval for each change and reads no names");

  // 11. Every change is recorded once, with who did it and why.
  const history = (await limits()).changes.map(
    (entry: { userId: string; reason: string; next: object }) => [
      entry.userId === gavin.id,
      entry.reason,
      entry.next,
    ],
  );
  assert.deepEqual(history, [
    [true, reason, { concurrentRuns: 7, monthlyCents: 200000 }],
    [true, "Launch week", { concurrentRuns: 1 }],
    [true, "Launch week", { monthlyCents: 160000 }],
    [true, "More customers this month", { monthlyCents: 150050 }],
  ]);
  check("Each change is recorded once with a reason");

  assert.deepEqual(errors, []);
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        synthetic: true,
        productionServer: true,
        command: "node test/admin-limits-browser.ts",
        viewports: [390, 1440],
        colorSchemes: ["light", "dark"],
        checks,
        history,
      },
      null,
      2,
    ),
  );
} finally {
  for (const client of clients) await client.close();
  await fixture.close();
  stripe.close();
}
