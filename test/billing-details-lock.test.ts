// Failures: saving billing details holds the workspace while Stripe answers; two
// saves of the same page both count; Lux saves what Stripe refused; another
// customer's details are saved after the connection changed.
import test from "node:test";
import assert from "node:assert/strict";
import { accountFree } from "./account-free.ts";
import { pageFixture } from "./page-fixture.ts";

test("billing details are saved without holding the workspace", async (t) => {
  const f = await pageFixture();
  process.env.STRIPE_SECRET_KEY = "synthetic";
  t.mock.method(console, "error", () => {});
  const free: boolean[] = [];
  const sent: string[] = [];
  let refuse = false,
    meanwhile = async () => {};
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      assert.equal(url.hostname, "api.stripe.com");
      free.push(await accountFree(f.pool, f.workspace));
      if (request.method === "POST") {
        sent.push(new URLSearchParams(await request.text()).get("name")!);
        await meanwhile();
        if (refuse) return new Response("{}", { status: 400 });
      }
      return Response.json({
        id: url.pathname.split("/").at(-1),
        metadata: { lux_owner: f.workspace },
        invoice_settings: { custom_fields: [{ name: "VAT", value: "1" }] },
      });
    },
  );
  const read = async () => (await f.open("/workspace/billing")).json();
  const save = (companyName: string, expectedRevision: string) =>
    f.open("/workspace/billing", {
      method: "PUT",
      body: {
        companyName,
        email: "billing@lux.test",
        purchaseOrder: "PO-1",
        expectedRevision,
      },
    });
  try {
    // Without a Stripe customer, nothing is sent.
    await save("First", (await read()).revision);
    assert.equal((await read()).companyName, "First");
    assert.deepEqual(sent, []);

    await f.pool.query(
      "UPDATE lux_workspace_billing SET stripe_customer_id='cus_1' WHERE owner=$1",
      [f.workspace],
    );
    const { revision } = await read();
    const both = await Promise.allSettled([
      save("Second", revision),
      save("Third", revision),
    ]);
    assert.deepEqual(both.map(({ status }) => status).sort(), [
      "fulfilled",
      "rejected",
    ]);
    const lost = both.find((one) => one.status === "rejected")!;
    assert.match(String(lost.reason), /Billing details changed/);
    assert.equal(sent.length, 1);
    assert.equal((await read()).companyName, sent[0]);
    assert(
      free.every((one) => one),
      "The workspace waited for Stripe.",
    );

    const saved = (await read()).companyName;
    refuse = true;
    await assert.rejects(save("Refused", (await read()).revision));
    assert.equal((await read()).companyName, saved);
    refuse = false;

    // An operator connects another customer while Stripe answers.
    meanwhile = async () =>
      void (await f.pool.query(
        "UPDATE lux_workspace_billing SET stripe_customer_id='cus_2' WHERE owner=$1",
        [f.workspace],
      ));
    await assert.rejects(save("Late", (await read()).revision), {
      status: 409,
    });
    assert.equal((await read()).companyName, saved);
    meanwhile = async () => {};
    await save("Fourth", (await read()).revision);
    assert.equal((await read()).companyName, "Fourth");
  } finally {
    await f.close();
  }
});
