// Failures: the invoice page waits for two Stripe requests one after the other;
// invoices show when the customer belongs to another workspace, or before that
// is known; an outage is reported as a wrong customer, or the other way around;
// the next page asks for the first page again.
import test from "node:test";
import assert from "node:assert/strict";
import { UserError } from "../src/domain.ts";
import { pageFixture } from "./page-fixture.ts";

test("the invoice page asks Stripe for both answers together", async (t) => {
  const f = await pageFixture();
  process.env.STRIPE_SECRET_KEY = "synthetic";
  t.mock.method(console, "error", () => {});
  let bound = f.workspace,
    down = "",
    open = 0,
    most = 0;
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, "api.stripe.com");
    asked.push(url.pathname + url.search);
    most = Math.max(most, ++open);
    const customer = url.pathname.startsWith("/v1/customers/");
    await new Promise((done) => setTimeout(done, customer ? 120 : 60));
    open--;
    if (down && url.pathname.includes(down))
      return new Response("{}", { status: 500 });
    return Response.json(
      customer
        ? { id: "cus_1", metadata: { lux_owner: bound } }
        : {
            has_more: true,
            data: [
              {
                id: "in_1",
                customer: "cus_1",
                number: "A-1",
                status: "paid",
                currency: "usd",
                total: 500,
                amount_paid: 500,
                due_date: null,
                hosted_invoice_url: "https://invoice.stripe.com/i/1",
                invoice_pdf: null,
              },
            ],
          },
    );
  });
  const page = async (query = "") => {
    asked.length = 0;
    most = 0;
    try {
      const response = await f.open(`/workspace/billing/invoices${query}`);
      return { status: response.status, body: await response.json() };
    } catch (error) {
      assert(error instanceof UserError);
      return { status: error.status, body: { error: error.message } };
    }
  };
  try {
    assert.deepEqual((await page()).body, {
      connected: false,
      invoices: [],
      nextCursor: null,
    });
    assert.equal(asked.length, 0);
    await f.pool.query(
      "INSERT INTO lux_workspace_billing(owner,profile,stripe_customer_id) VALUES($1,'{}','cus_1')",
      [f.workspace],
    );
    const first = await page();
    assert.equal(first.status, 200);
    assert.equal(most, 2);
    assert.equal(asked.length, 2);
    assert.equal(first.body.invoices[0].number, "A-1");
    assert.equal(first.body.nextCursor, "in_1");
    await page("?cursor=in_1");
    assert(asked.some((path) => path.includes("starting_after=in_1")));

    // The binding decides first, whatever the list says.
    bound = "workspace:other";
    for (down of ["", "invoices"]) {
      const refused = await page();
      assert.equal(refused.status, 409);
      assert.match(refused.body.error, /not bound to this workspace/);
      assert(!JSON.stringify(refused.body).includes("A-1"));
    }
    bound = f.workspace;
    for (down of ["customers", "invoices"])
      assert.equal((await page()).status, 503);
    assert.equal(open, 0);
  } finally {
    delete process.env.STRIPE_SECRET_KEY;
    await f.close();
  }
});
