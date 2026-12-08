import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { enterpriseBrowser } from "./enterprise-browser.ts";
const f = await enterpriseFixture("billing-controls-browser");
const user = `user_billing_browser_${randomUUID().replaceAll("-", "")}`;
const owner = (await f.call(user, "/workspaces", "POST", { name: "Acme" })).data
  .owner;
const project = (
  await f.call(
    user,
    "/projects",
    "POST",
    { name: "Checkout", origin: "https://staging.example.test" },
    owner,
  )
).data;
const customer = "cus_browserFixture";
await f.pool.query(
  "INSERT INTO lux_workspace_billing(owner,stripe_customer_id,profile) VALUES($1,$2,$3)",
  [
    owner,
    customer,
    { companyName: "Acme", email: "accounts@example.test", purchaseOrder: "" },
  ],
);
process.env.STRIPE_SECRET_KEY = `offline-${randomUUID()}`;
const upstream = globalThis.fetch;
let outage = false;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init),
    url = new URL(request.url);
  if (url.hostname !== "api.stripe.com") return upstream(input, init);
  if (outage) return Response.json({ error: {} }, { status: 503 });
  if (url.pathname === `/v1/customers/${customer}`)
    return Response.json({
      id: customer,
      metadata: { lux_owner: owner },
      name: "Acme",
      email: "accounts@example.test",
      invoice_settings: { custom_fields: [] },
    });
  assert.equal(url.pathname, "/v1/invoices");
  assert.equal(url.searchParams.get("customer"), customer);
  return Response.json({
    data: [
      {
        id: "in_browserFixture",
        customer,
        number: "ACME-001",
        status: "paid",
        currency: "usd",
        total: 12500,
        amount_paid: 12500,
        due_date: null,
        hosted_invoice_url: "https://invoice.stripe.com/i/fixture",
        invoice_pdf: "https://invoice.stripe.com/pdf/fixture",
      },
      {
        id: "in_jpyFixture",
        customer,
        number: "ACME-002",
        status: "open",
        currency: "jpy",
        total: 500,
        amount_paid: 0,
        due_date: null,
        hosted_invoice_url: null,
        invoice_pdf: null,
      },
      {
        id: "in_iskFixture",
        customer,
        number: "ACME-003",
        status: "paid",
        currency: "isk",
        total: 500,
        amount_paid: 500,
        due_date: null,
        hosted_invoice_url: null,
        invoice_pdf: null,
      },
    ],
    has_more: false,
  });
};
const app = await enterpriseBrowser(f, "billing-controls");
try {
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"] as const) {
      const { page, context } = await app.page(user, owner, width, theme);
      await page.goto(new URL("#usage", page.url()).toString());
      await page
        .getByRole("button", { name: "Project budgets", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Edit limits for Checkout", exact: true })
        .click();
      await page
        .getByLabel("Monthly spending limit (USD)", { exact: true })
        .fill("100");
      await page.getByLabel("Concurrent run limit", { exact: true }).fill("1");
      await page
        .getByLabel("Estimated cost alert (USD)", { exact: true })
        .fill("25");
      assert.deepEqual(
        (await app.audit(page, `${width}-${theme}-limits`)).findings,
        [],
      );
      await page
        .getByRole("button", { name: "Save project limits", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Edit limits for Checkout", exact: true })
        .waitFor();
      const saved = (
        await f.call(
          user,
          `/workspace/usage/projects/${project.id}`,
          "GET",
          undefined,
          owner,
        )
      ).data;
      assert.equal(saved.monthlyCents, 10000);
      assert.equal(saved.thresholdCents, 2500);
      await page
        .getByRole("button", { name: "Project budgets", exact: true })
        .click();
      await page
        .getByRole("button", {
          name: "Billing details and invoices",
          exact: true,
        })
        .click();
      await page
        .getByLabel("Purchase order", { exact: true })
        .fill(`PO-${width}-${theme}`);
      await page
        .getByRole("button", { name: "Save billing details", exact: true })
        .click();
      await page.getByText("Billing details saved.", { exact: true }).waitFor();
      await page.getByText("$125.00 · paid", { exact: true }).waitFor();
      assert(await page.getByText(/500.*open/).count());
      assert(await page.getByText(/ISK.*5.*paid/).count());
      assert.deepEqual(
        (await app.audit(page, `${width}-${theme}-invoices`)).findings,
        [],
      );
      outage = true;
      await page
        .getByRole("button", { name: "Refresh invoices", exact: true })
        .click();
      await page.getByText(/Lux is temporarily unavailable/).waitFor();
      assert.deepEqual(
        (await app.audit(page, `${width}-${theme}-outage`)).findings,
        [],
      );
      outage = false;
      await page
        .getByRole("button", { name: "Refresh invoices", exact: true })
        .click();
      await page
        .getByText(/Lux is temporarily unavailable/)
        .waitFor({ state: "hidden" });
      await context.close();
    }
} finally {
  globalThis.fetch = upstream;
  await app.close();
  await f.close();
}
