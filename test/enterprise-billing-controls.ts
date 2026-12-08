// Failures: billing sees target content, project admission races its limits,
// continuation skips limits, data erasure loses financial attribution, delayed
// estimates look like hard dollar caps, or invoice access crosses customers.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { PostgresStore } from "../src/postgres.ts";
import { recordModelUsage, runSourceCosts, accountCost } from "../src/costs.ts";
import { checkProjectCostAlerts } from "../src/project-allowances.ts";
import { processRunDataDeletions } from "../src/run-data-deletions.ts";
import { seal } from "../src/secrets.ts";
import { enqueue } from "../src/hosted-runs.ts";
const f = await enterpriseFixture("billing-controls"),
  storage = await enterpriseStorage();
const user = `user_finance_${randomUUID().replaceAll("-", "")}`,
  billing = `user_billing_${randomUUID().replaceAll("-", "")}`,
  operator = `user_platform_${randomUUID().replaceAll("-", "")}`;
Object.assign(process.env, {
  LUX_OPERATOR_USER_IDS: operator,
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_offline",
  CLERK_SECRET_KEY: "sk_test_offline",
  CLERK_WEBHOOK_SIGNING_SECRET: "offline",
  STRIPE_SECRET_KEY: `offline-${randomUUID()}`,
});
try {
  const owner = (await f.call(user, "/workspaces", "POST", { name: "Finance" }))
    .data.owner;
  const call = (path: string, method = "GET", body?: unknown, actor = user) =>
    f.call(actor, path, method, body, owner);
  const invited = (
    await call("/workspace/invitations", "POST", {
      email: `${billing}@example.test`,
      role: "billing",
    })
  ).data;
  assert.equal(
    (
      await f.call(billing, "/workspace/invitations/accept", "POST", {
        token: invited.token,
      })
    ).status,
    200,
  );
  const project = (
    await call("/projects", "POST", {
      name: "Checkout",
      origin: "https://private.example.test",
    })
  ).data;
  const agent = (
    await call("/agents", "POST", {
      projectId: project.id,
      model: "gpt-6.2-sol",
      maxMinutes: 1,
      maxCostCents: 100,
    })
  ).data;
  assert.equal(
    (await call(`/projects/${project.id}`, "GET", undefined, billing)).status,
    403,
  );
  let usage = await call("/workspace/usage", "GET", undefined, billing);
  assert.equal(usage.status, 200, JSON.stringify(usage.data));
  const row = () =>
    usage.data.projects.find(
      (item: { projectId: string }) => item.projectId === project.id,
    );
  const save = async (cents: number, concurrent = 1, threshold = 1) => {
    usage = await call("/workspace/usage", "GET", undefined, billing);
    return call(
      `/workspace/usage/projects/${project.id}`,
      "PUT",
      {
        monthlyCents: cents,
        concurrentRuns: concurrent,
        thresholdCents: threshold,
        expectedRevision: row().revision,
      },
      billing,
    );
  };
  assert.equal((await save(99)).status, 200);
  const denied = await call(`/agents/${agent.id}/runs`, "POST", {});
  assert.equal(denied.status, 409);
  assert.match(denied.data.error, /project.*spending limit/i);
  assert.equal(
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM lux_records WHERE owner=$1 AND kind='run'",
        [owner],
      )
    ).rows[0].n,
    0,
  );
  await save(200);
  await f.pool.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
    [owner, seal(`offline-${randomUUID()}`, `${owner}:openai`)],
  );
  const started = await call(`/agents/${agent.id}/runs`, "POST", {});
  assert.equal(started.status, 201, JSON.stringify(started.data));
  const run = started.data;
  usage = await call("/workspace/usage", "GET", undefined, billing);
  assert.equal(row().reservedCents, 100);
  assert.equal(row().activeRuns, 1);
  await assert.rejects(
    () => enqueue(new PostgresStore(owner, f.pool), agent.id),
    /project's concurrent run limit/,
  );
  const oldRevision = row().revision;
  await save(100);
  assert.equal(
    (
      await call(
        `/workspace/usage/projects/${project.id}`,
        "PUT",
        {
          monthlyCents: 200,
          concurrentRuns: 2,
          thresholdCents: 1,
          expectedRevision: oldRevision,
        },
        billing,
      )
    ).status,
    409,
  );
  const store = new PostgresStore(owner, f.pool);
  await recordModelUsage(
    store,
    run,
    run.sessionAttempt,
    "sess_financial",
    "__session__",
    "idle",
    {
      input_tokens: 1000000,
      output_tokens: 0,
      total_tokens: 1000000,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
    "explore",
  );
  const webhook = randomUUID();
  await f.pool.query(
    "INSERT INTO lux_webhooks(id,owner,kind,target_box) VALUES($1,$2,'automation','offline')",
    [webhook, owner],
  );
  await checkProjectCostAlerts();
  await checkProjectCostAlerts();
  assert.equal(
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM lux_webhook_deliveries WHERE owner=$1 AND event_type='cost.threshold'",
        [owner],
      )
    ).rows[0].n,
    1,
  );
  await store.update("run", run.id, { state: "stopping" });
  await store.update("run", run.id, {
    state: "stopped",
    completedAt: new Date().toISOString(),
  });
  await f.pool.query(
    "UPDATE lux_reservations SET charged_minutes=1,charged_cents=1,settled_at=now(),worker_estimated_usd_micros=0 WHERE owner=$1 AND run_id=$2",
    [owner, run.id],
  );
  await store.query(
    "INSERT INTO lux_sessions(session_id,run_id,owner,closed) VALUES('sess_missing_financial',$1,$2,true)",
    [run.id, owner],
  );
  assert.equal((await accountCost(store)).unknownSessions, 1);
  const costBefore = await runSourceCosts(store);
  const deletion = await call("/workspace/data/deletions", "POST", {
    runId: run.id,
  });
  assert.equal(deletion.status, 202);
  for (let attempt = 0; attempt < 10; attempt++) {
    await processRunDataDeletions(1, Date.now() + 3000);
    if (
      (await call(`/workspace/data/deletions/${deletion.data.id}`)).data
        .state === "complete"
    )
      break;
  }
  assert.equal(
    (await call(`/workspace/data/deletions/${deletion.data.id}`)).data.state,
    "complete",
  );
  assert.deepEqual(
    await runSourceCosts(store),
    costBefore,
    "Erasure retains the same source-level financial estimate.",
  );
  usage = await call("/workspace/usage", "GET", undefined, billing);
  assert.equal(row().usedCents, 1);
  assert(row().estimatedMicros > 0);
  assert.equal(row().activeRuns, 0);
  assert.equal(
    (await accountCost(store)).unknownSessions,
    1,
    "Missing metering stays visible after content erasure.",
  );
  assert.equal(row().incomplete, true);
  const facts = JSON.stringify(
    (
      await f.pool.query(
        "SELECT facts FROM lux_run_attribution WHERE owner=$1 AND run_id=$2",
        [owner, run.id],
      )
    ).rows[0].facts,
  );
  assert(!facts.includes("private.example.test"));
  assert(!facts.includes(agent.task));
  const allowance = await f.call(
    operator,
    "/operator/workspace-allowance",
    "PUT",
    {
      workspace: owner,
      monthlyCents: 500,
      concurrentRuns: 3,
      reason: "Enterprise contract",
      applyToUserLimits: true,
    },
  );
  assert.equal(allowance.status, 200, JSON.stringify(allowance.data));
  assert.equal(
    (
      await call(
        "/account",
        "PUT",
        { monthlyCents: 400, concurrentRuns: 2 },
        billing,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await call(
        "/account",
        "PUT",
        { monthlyCents: 501, concurrentRuns: 2 },
        billing,
      )
    ).status,
    409,
  );
  // Stripe remains an HTTP boundary fixture; no customer/invoice/payment is created.
  const upstream = globalThis.fetch,
    customerId = "cus_enterpriseFixture";
  let stripeStatus = 200,
    stripeOwner = owner,
    invoiceCustomer = customerId;
  let fieldValue = "";
  const stripeCalls: string[] = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init),
      url = new URL(request.url);
    if (url.hostname !== "api.stripe.com") return upstream(input, init);
    stripeCalls.push(`${request.method} ${url.pathname}`);
    if (stripeStatus !== 200)
      return Response.json(
        { error: { message: "Offline outage" } },
        { status: stripeStatus },
      );
    if (url.pathname === `/v1/customers/${customerId}`) {
      if (request.method === "POST") {
        const form = new URLSearchParams(await request.text());
        fieldValue =
          form.get("invoice_settings[custom_fields][1][value]") || "";
        assert.equal(
          form.get("invoice_settings[custom_fields][0][name]"),
          "Contract",
        );
      }
      return Response.json({
        id: customerId,
        metadata: { lux_owner: stripeOwner },
        name: "Acme",
        email: "accounts@example.test",
        invoice_settings: {
          custom_fields: [{ name: "Contract", value: "Annual" }],
        },
      });
    }
    if (url.pathname === "/v1/invoices") {
      assert.equal(url.searchParams.get("customer"), customerId);
      return Response.json({
        data: [
          {
            id: "in_enterpriseFixture",
            customer: invoiceCustomer,
            number: "ACME-001",
            status: "paid",
            currency: "usd",
            total: 12500,
            amount_paid: 12500,
            due_date: null,
            hosted_invoice_url: "https://invoice.stripe.com/i/fixture",
            invoice_pdf: "https://invoice.stripe.com/pdf/fixture",
          },
        ],
        has_more: false,
      });
    }
    throw new Error("Unexpected Stripe mutation");
  };
  try {
    assert.equal(
      (
        await f.call(operator, "/operator/workspace-billing", "PUT", {
          workspace: owner,
          customerId,
          reason: "Existing contract customer",
        })
      ).status,
      200,
    );
    const profile = (
      await call("/workspace/billing", "GET", undefined, billing)
    ).data;
    const changed = await call(
      "/workspace/billing",
      "PUT",
      {
        companyName: "Acme",
        email: "accounts@example.test",
        purchaseOrder: "PO-2026-42",
        expectedRevision: profile.revision,
      },
      billing,
    );
    assert.equal(changed.status, 200, JSON.stringify(changed.data));
    assert.equal(fieldValue, "PO-2026-42");
    assert.equal(
      (
        await call(
          "/workspace/billing",
          "PUT",
          {
            companyName: "Old",
            email: "",
            purchaseOrder: "",
            expectedRevision: profile.revision,
          },
          billing,
        )
      ).status,
      409,
    );
    const invoices = await call(
      "/workspace/billing/invoices",
      "GET",
      undefined,
      billing,
    );
    assert.equal(invoices.status, 200);
    assert.equal(invoices.data.invoices[0].amountPaid, 12500);
    invoiceCustomer = "cus_otherCompany";
    assert.equal(
      (await call("/workspace/billing/invoices", "GET", undefined, billing))
        .status,
      502,
    );
    invoiceCustomer = customerId;
    stripeOwner = `workspace:${randomUUID()}`;
    assert.equal(
      (await call("/workspace/billing/invoices", "GET", undefined, billing))
        .status,
      409,
    );
    stripeOwner = owner;
    stripeStatus = 503;
    assert.equal(
      (await call("/workspace/billing/invoices", "GET", undefined, billing))
        .status,
      503,
    );
    assert(
      !stripeCalls.some(
        (value) =>
          value.startsWith("POST") &&
          !value.includes(`/customers/${customerId}`),
      ),
    );
  } finally {
    globalThis.fetch = upstream;
  }
  console.log(
    "Project admission, retained financial attribution, role isolation, cost-alert deduplication, allowance caps, scoped invoices, PO preservation, stale saves, and billing outage passed.",
  );
} finally {
  await storage.close();
  await f.close();
}
