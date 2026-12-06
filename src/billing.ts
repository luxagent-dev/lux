import { log } from "./operational-logs.ts";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import * as z from "zod";
import { ensure, UserError } from "./domain.ts";
import { PostgresStore } from "./postgres.ts";
import { prepaidMode, PREPAID_MARKUP_PERCENT } from "./prepaid.ts";
import { CREDIT_PURCHASE_CENTS } from "./pricing.ts";

const creditEnd = "2099-12-31T00:00:00.000Z";
const amountSchema = z
  .object({
    amountCents: z
      .number()
      .int()
      .min(CREDIT_PURCHASE_CENTS.min)
      .max(CREDIT_PURCHASE_CENTS.max),
  })
  .strict();

type StripeObject = {
  id: string;
  url?: string;
  payment_status?: string;
  status?: string;
  customer?: string;
  charge?: string;
  amount_total?: number;
  currency?: string;
  payment_intent?: string;
  latest_charge?: {
    paid?: boolean;
    balance_transaction?: {
      id?: string;
      currency?: string;
      amount?: number;
      fee?: number;
      net?: number;
    } | null;
  };
  metadata?: { purchase_id?: string; owner?: string };
  data?: { id: string; type: string }[];
};

export async function stripe<T = StripeObject>(
  path: string,
  form?: URLSearchParams,
  idempotencyKey?: string,
): Promise<T> {
  ensure(process.env.STRIPE_SECRET_KEY, "Stripe is unavailable.", 503);
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: form ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
      ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: form?.toString(),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok)
    throw new UserError(
      "Stripe could not complete billing. Try again later.",
      503,
    );
  return response.json();
}

const metronomeRecords = z.array(z.unknown()).optional();
const metronomeId = z.object({ id: z.string().uuid() });
const metronomeName = z.object({ name: z.string() });
const metronomeCommit = z.object({
  id: z.string(),
  product: z.object({ id: z.string() }).optional(),
  type: z.string().optional(),
  access_schedule: z
    .object({
      schedule_items: z.array(z.object({ amount: z.number() })).optional(),
    })
    .optional(),
});
const metronomeContract = z.object({ commits: metronomeRecords });

function findNamed(records: unknown[] | undefined, name: string) {
  return records?.find(
    (item) => metronomeName.safeParse(item).data?.name === name,
  );
}

async function metronome<T>(
  schema: z.ZodType<T>,
  path: string,
  body?: unknown,
): Promise<T> {
  ensure(process.env.METRONOME_API_TOKEN, "Metronome is unavailable.", 503);
  const response = await fetch(`https://api.metronome.com${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${process.env.METRONOME_API_TOKEN}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok)
    throw new UserError(
      "Metronome could not complete billing. Try again later.",
      503,
    );
  const parsed = schema.safeParse(
    ((await response.json()) as { data?: unknown }).data,
  );
  ensure(parsed.success, "Metronome returned an unexpected response.", 503);
  return parsed.data;
}

async function provision(store: PostgresStore) {
  ensure(
    process.env.LUX_METRONOME_RATE_CARD_ID &&
      process.env.LUX_METRONOME_DELIVERY_METHOD_ID,
    "Billing setup is incomplete.",
    503,
  );
  await store.query(
    "INSERT INTO lux_prepaid_accounts(owner) VALUES($1) ON CONFLICT DO NOTHING",
    [store.owner],
  );
  let account = (
    await store.query(
      "SELECT * FROM lux_prepaid_accounts WHERE owner=$1 FOR UPDATE",
      [store.owner],
    )
  ).rows[0];
  if (!account.stripe_customer_id) {
    const customer = await stripe(
      "customers",
      new URLSearchParams({
        description: `Lux account ${store.owner}`,
        "metadata[lux_owner]": store.owner,
      }),
      `lux-customer-${store.owner}`,
    );
    ensure(customer.id.startsWith("cus_"), "Stripe customer is invalid.", 503);
    await store.query(
      "UPDATE lux_prepaid_accounts SET stripe_customer_id=$2 WHERE owner=$1",
      [store.owner, customer.id],
    );
    account.stripe_customer_id = customer.id;
  }
  if (!account.metronome_customer_id) {
    const listed = await metronome(
      metronomeRecords,
      `/v1/customers?ingest_alias=${encodeURIComponent(store.owner)}`,
    );
    const foundCustomer =
      listed?.[0] ??
      (await metronome(z.unknown(), "/v1/customers", {
        name: `Lux ${store.owner}`,
        ingest_aliases: [store.owner],
        customer_billing_provider_configurations: [
          {
            billing_provider: "stripe",
            delivery_method_id: process.env.LUX_METRONOME_DELIVERY_METHOD_ID,
            configuration: {
              stripe_customer_id: account.stripe_customer_id,
              stripe_collection_method: "charge_automatically",
            },
          },
        ],
      }));
    const customer = metronomeId.safeParse(foundCustomer);
    ensure(customer.success, "Metronome customer is invalid.", 503);
    await store.query(
      "UPDATE lux_prepaid_accounts SET metronome_customer_id=$2 WHERE owner=$1",
      [store.owner, customer.data.id],
    );
    account.metronome_customer_id = customer.data.id;
  }
  if (!account.metronome_contract_id) {
    const contracts = await metronome(metronomeRecords, "/v2/contracts/list", {
      customer_id: account.metronome_customer_id,
    });
    const foundContract =
      findNamed(contracts, `Lux prepaid ${store.owner}`) ??
      (await metronome(z.unknown(), "/v1/contracts/create", {
        customer_id: account.metronome_customer_id,
        name: `Lux prepaid ${store.owner}`,
        starting_at: new Date(
          Math.floor(Date.now() / 3600000) * 3600000,
        ).toISOString(),
        rate_card_id: process.env.LUX_METRONOME_RATE_CARD_ID,
        billing_provider_configuration: {
          billing_provider: "stripe",
          delivery_method: "direct_to_billing_provider",
        },
      }));
    const contract = metronomeId.safeParse(foundContract);
    ensure(contract.success, "Metronome contract is invalid.", 503);
    await store.query(
      "UPDATE lux_prepaid_accounts SET metronome_contract_id=$2 WHERE owner=$1",
      [store.owner, contract.data.id],
    );
    account.metronome_contract_id = contract.data.id;
  }
  return account;
}

export async function billingStatus(store: PostgresStore, historyOnly = false) {
  if (historyOnly) {
    const [account, purchases] = await Promise.all([
      store.query(
        "SELECT available_usd_micros FROM lux_prepaid_accounts WHERE owner=$1",
        [store.owner],
      ),
      store.query(
        "SELECT id,amount_cents,credited_cents,state,created_at FROM lux_prepaid_purchases WHERE owner=$1 ORDER BY created_at DESC LIMIT 10",
        [store.owner],
      ),
    ]);
    return {
      enabled: false,
      currency: "usd",
      availableUsdMicros: Number(account.rows[0]?.available_usd_micros || 0),
      purchases: purchases.rows,
    };
  }
  if (!prepaidMode()) return { enabled: false };
  const pendingPayment = (
    await store.query(
      "SELECT id,stripe_checkout_session_id FROM lux_prepaid_purchases WHERE owner=$1 AND state='pending' ORDER BY created_at DESC LIMIT 1",
      [store.owner],
    )
  ).rows[0];
  if (pendingPayment?.stripe_checkout_session_id) {
    const session = await stripe(
      `checkout/sessions/${pendingPayment.stripe_checkout_session_id}`,
    );
    if (session.payment_status === "paid") {
      try {
        await store.transaction(() => releaseCredits(store, pendingPayment.id));
      } catch (error) {
        log.error("Credit grant needs another attempt.", error);
      }
    } else if (session.status === "expired") {
      await store.query(
        "UPDATE lux_prepaid_purchases SET state='failed',updated_at=now() WHERE id=$1 AND owner=$2 AND state='pending'",
        [pendingPayment.id, store.owner],
      );
    }
  }
  const account = (
    await store.query(
      "SELECT available_usd_micros,stripe_customer_id,payment_blocked FROM lux_prepaid_accounts WHERE owner=$1",
      [store.owner],
    )
  ).rows[0];
  const pending = (
    await store.query(
      "SELECT id,amount_cents,credited_cents,state,created_at FROM lux_prepaid_purchases WHERE owner=$1 ORDER BY created_at DESC LIMIT 10",
      [store.owner],
    )
  ).rows;
  return {
    enabled: true,
    currency: "usd",
    markupPercent: PREPAID_MARKUP_PERCENT,
    minimumCents: 100,
    maximumCents: 50000,
    creditEnd,
    availableUsdMicros: Number(account?.available_usd_micros || 0),
    cardPresent: await hasBillingCard(account?.stripe_customer_id),
    setupUrl: `${process.env.APP_ORIGIN}/?billing=setup`,
    purchases: pending,
    feesDeducted: true,
    paymentBlocked: !!account?.payment_blocked,
  };
}

async function hasBillingCard(customerId?: string) {
  if (!customerId) return false;
  const result = await stripe(
    `customers/${encodeURIComponent(customerId)}/payment_methods?type=card&limit=1`,
  );
  return result.data?.some((method) => method.type === "card") ?? false;
}

export async function requireBillingCard(store: PostgresStore) {
  if (!prepaidMode()) return;
  const account = (
    await store.query(
      "SELECT stripe_customer_id FROM lux_prepaid_accounts WHERE owner=$1",
      [store.owner],
    )
  ).rows[0];
  ensure(
    await hasBillingCard(account?.stripe_customer_id),
    "Add a card and credits in Billing and credits before starting a run.",
    402,
  );
}

export async function createCheckout(store: PostgresStore, input: unknown) {
  ensure(prepaidMode(), "Prepaid billing is not enabled.", 404);
  ensure(process.env.APP_ORIGIN, "App origin is unavailable.", 503);
  const { amountCents } = amountSchema.parse(input);
  return store.transaction(async () => {
    const existing = (
      await store.query(
        "SELECT payment_blocked FROM lux_prepaid_accounts WHERE owner=$1 FOR UPDATE",
        [store.owner],
      )
    ).rows[0];
    ensure(
      !existing?.payment_blocked,
      "Payment needs review before buying more credits.",
      402,
    );
    const account = await provision(store);
    let purchase = (
      await store.query(
        "SELECT * FROM lux_prepaid_purchases WHERE owner=$1 AND state='pending' ORDER BY created_at DESC LIMIT 1 FOR UPDATE",
        [store.owner],
      )
    ).rows[0];
    if (purchase?.stripe_checkout_session_id) {
      const session = await stripe(
        `checkout/sessions/${purchase.stripe_checkout_session_id}`,
      );
      if (session.payment_status === "paid") {
        await releaseCredits(store, purchase.id);
        purchase = null;
      } else if (session.status === "expired") {
        await store.query(
          "UPDATE lux_prepaid_purchases SET state='failed',updated_at=now() WHERE id=$1",
          [purchase.id],
        );
        purchase = null;
      } else {
        ensure(
          purchase.amount_cents === amountCents,
          "Finish the current credit purchase first.",
          409,
        );
        ensure(session.url, "Checkout session is unavailable.", 503);
        return { url: session.url };
      }
    }
    if (purchase && purchase.amount_cents !== amountCents)
      throw new UserError("Finish the current credit purchase first.", 409);
    const id = purchase?.id || randomUUID();
    if (!purchase)
      await store.query(
        "INSERT INTO lux_prepaid_purchases(id,owner,amount_cents,state,deduct_fees) VALUES($1,$2,$3,'pending',true)",
        [id, store.owner, amountCents],
      );
    const form = new URLSearchParams({
      mode: "payment",
      customer: account.stripe_customer_id,
      success_url: `${process.env.APP_ORIGIN}/?billing=success`,
      cancel_url: `${process.env.APP_ORIGIN}/?billing=cancel`,
      "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][product]":
        process.env.LUX_STRIPE_CREDIT_PRODUCT_ID || "",
      "line_items[0][price_data][unit_amount]": String(amountCents),
      "line_items[0][quantity]": "1",
      "metadata[purchase_id]": id,
      "metadata[owner]": store.owner,
      "payment_intent_data[metadata][purchase_id]": id,
      "payment_method_types[0]": "card",
      "payment_intent_data[setup_future_usage]": "on_session",
    });
    ensure(
      process.env.LUX_STRIPE_CREDIT_PRODUCT_ID,
      "Credit product is unavailable.",
      503,
    );
    const session = await stripe(
      "checkout/sessions",
      form,
      `lux-purchase-${id}`,
    );
    ensure(session.id.startsWith("cs_"), "Checkout session is invalid.", 503);
    ensure(session.url, "Checkout session is unavailable.", 503);
    await store.query(
      "UPDATE lux_prepaid_purchases SET stripe_checkout_session_id=$2,updated_at=now() WHERE id=$1",
      [id, session.id],
    );
    return { url: session.url };
  });
}

async function releaseCredits(store: PostgresStore, purchaseId: string) {
  const purchase = (
    await store.query(
      "SELECT * FROM lux_prepaid_purchases WHERE id=$1 AND owner=$2 FOR UPDATE",
      [purchaseId, store.owner],
    )
  ).rows[0];
  if (!purchase || purchase.state === "paid") return;
  ensure(
    purchase.stripe_checkout_session_id,
    "Purchase session is unavailable.",
    503,
  );
  const session = await stripe(
    `checkout/sessions/${purchase.stripe_checkout_session_id}`,
  );
  ensure(session.payment_status === "paid", "Payment is not complete.", 409);
  const account = (
    await store.query(
      "SELECT * FROM lux_prepaid_accounts WHERE owner=$1 FOR UPDATE",
      [store.owner],
    )
  ).rows[0];
  ensure(
    account?.metronome_contract_id && account?.metronome_customer_id,
    "Billing account is unavailable.",
    503,
  );
  ensure(
    session.id === purchase.stripe_checkout_session_id &&
      session.customer === account.stripe_customer_id &&
      session.metadata?.purchase_id === purchaseId &&
      session.metadata.owner === store.owner &&
      session.currency === "usd" &&
      session.amount_total === purchase.amount_cents,
    "Paid checkout does not match this credit purchase.",
    503,
  );
  let creditedCents = purchase.amount_cents;
  if (purchase.deduct_fees) {
    ensure(
      session.payment_intent?.startsWith("pi_"),
      "Payment fee details are pending.",
      409,
    );
    const payment = await stripe(
      `payment_intents/${encodeURIComponent(session.payment_intent!)}?expand[]=latest_charge.balance_transaction`,
    );
    const transaction = payment.latest_charge?.balance_transaction;
    ensure(
      payment.latest_charge?.paid &&
        transaction?.currency === "usd" &&
        transaction.amount === purchase.amount_cents &&
        Number.isSafeInteger(transaction.fee) &&
        transaction.fee! >= 0 &&
        Number.isSafeInteger(transaction.net) &&
        transaction.net === transaction.amount! - transaction.fee! &&
        transaction.net > 0,
      "Payment fees are pending or invalid. Credits remain unavailable.",
      409,
    );
    creditedCents = transaction.net!;
  }
  const commit = await grantCredits(
    account,
    `Lux credits ${purchaseId}`,
    creditedCents,
    `lux-${purchaseId}`,
  );
  await store.query(
    "UPDATE lux_prepaid_purchases SET state='paid',metronome_commit_id=$2,credited_cents=$3,updated_at=now() WHERE id=$1",
    [purchaseId, commit.id, creditedCents],
  );
  await store.query(
    "UPDATE lux_prepaid_accounts SET available_usd_micros=available_usd_micros+$2,updated_at=now() WHERE owner=$1",
    [store.owner, creditedCents * 10000],
  );
}

async function grantCredits(
  account: { metronome_customer_id: string; metronome_contract_id: string },
  name: string,
  amountCents: number,
  uniquenessKey: string,
) {
  const findCommit = async () =>
    findNamed(
      (
        await metronome(metronomeContract.optional(), "/v2/contracts/get", {
          customer_id: account.metronome_customer_id,
          contract_id: account.metronome_contract_id,
        })
      )?.commits,
      name,
    );
  let commit = await findCommit();
  if (!commit) {
    const now = new Date(
      Math.floor(Date.now() / 3600000) * 3600000,
    ).toISOString();
    try {
      await metronome(z.unknown(), "/v2/contracts/edit", {
        customer_id: account.metronome_customer_id,
        contract_id: account.metronome_contract_id,
        uniqueness_key: uniquenessKey,
        add_commits: [
          {
            name,
            product_id: process.env.LUX_METRONOME_CREDIT_PRODUCT_ID,
            type: "prepaid",
            rate_type: "commit_rate",
            priority: 100,
            access_schedule: {
              schedule_items: [
                {
                  amount: amountCents,
                  starting_at: now,
                  ending_before: creditEnd,
                },
              ],
            },
          },
        ],
      });
    } catch (error) {
      commit = await findCommit();
      if (!commit) throw error;
    }
    commit ??= await findCommit();
  }
  const parsed = metronomeCommit.safeParse(commit);
  ensure(parsed.success, "Metronome did not confirm the credit grant.", 503);
  const granted = parsed.data;
  ensure(
    granted.product?.id === process.env.LUX_METRONOME_CREDIT_PRODUCT_ID &&
      granted.type?.toLowerCase() === "prepaid" &&
      granted.access_schedule?.schedule_items?.reduce(
        (total, item) => total + item.amount,
        0,
      ) === amountCents,
    "Metronome credit grant does not match this purchase.",
    503,
  );
  return granted;
}

export async function coverBudgetOverrun(
  store: PostgresStore,
  runId: string,
  micros: number,
) {
  const account = (
    await store.query(
      "SELECT metronome_customer_id,metronome_contract_id FROM lux_prepaid_accounts WHERE owner=$1",
      [store.owner],
    )
  ).rows[0];
  ensure(
    account?.metronome_customer_id && account?.metronome_contract_id,
    "Billing account is unavailable.",
    503,
  );
  await grantCredits(
    account,
    `Lux budget overrun ${runId}`,
    Math.ceil(micros / 10000),
    `lux-overrun-${runId}`,
  );
}

export function verifyStripeBillingSignature(
  body: Buffer,
  signature: string | null,
  secret: string,
  now = Date.now(),
) {
  const parts = signature?.split(",") || [];
  const timestamp = parts
    .find((part) => part.trim().startsWith("t="))
    ?.trim()
    .slice(2);
  const signatures = parts
    .filter((part) => part.trim().startsWith("v1="))
    .map((part) => part.trim().slice(3));
  ensure(
    timestamp &&
      /^\d+$/.test(timestamp) &&
      Math.abs(now / 1000 - Number(timestamp)) < 300,
    "Invalid webhook time.",
    401,
  );
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(body)
    .digest("hex");
  ensure(
    signatures.some(
      (value) =>
        value.length === expected.length &&
        timingSafeEqual(Buffer.from(value), Buffer.from(expected)),
    ),
    "Invalid webhook signature.",
    401,
  );
}

export async function handleStripeBillingWebhook(request: Request) {
  ensure(
    process.env.STRIPE_WEBHOOK_SECRET,
    "Billing webhook is unavailable.",
    503,
  );
  const body = Buffer.from(await request.arrayBuffer());
  ensure(body.length <= 65536, "Webhook body is too large.", 413);
  verifyStripeBillingSignature(
    body,
    request.headers.get("stripe-signature"),
    process.env.STRIPE_WEBHOOK_SECRET,
  );
  const event = JSON.parse(body.toString()) as {
    type?: string;
    data?: { object?: StripeObject };
  };
  if (
    ["charge.refunded", "charge.dispute.created"].includes(event.type || "")
  ) {
    const object = event.data?.object;
    const charge =
      event.type === "charge.dispute.created" && object?.charge
        ? await stripe(`charges/${encodeURIComponent(object.charge)}`)
        : object;
    if (charge?.customer) {
      const platform = new PostgresStore("__billing__");
      const row = (
        await platform.query(
          "SELECT owner FROM lux_prepaid_accounts WHERE stripe_customer_id=$1",
          [charge.customer],
        )
      ).rows[0];
      if (row) {
        const account = new PostgresStore(row.owner);
        await account.transaction(async () => {
          await account.query(
            "UPDATE lux_prepaid_accounts SET payment_blocked=true,updated_at=now() WHERE owner=$1",
            [row.owner],
          );
          await account.query(
            `UPDATE lux_records SET data=data || '{"state":"stopping","stopReason":"Payment needs review"}'::jsonb WHERE owner=$1 AND kind='run' AND data->>'state' NOT IN ('completed','stopped','failed')`,
            [row.owner],
          );
          await account.query(
            `UPDATE lux_records SET data=(data-'nextRunAt'-'cronExpression') || '{"intervalMinutes":0}'::jsonb WHERE owner=$1 AND kind='agent'`,
            [row.owner],
          );
          await account.query(
            "UPDATE lux_jobs SET expires_at=now() WHERE owner=$1 AND state<>'retired'",
            [row.owner],
          );
        });
      }
    }
    return Response.json({ received: true });
  }
  if (
    ![
      "checkout.session.completed",
      "checkout.session.async_payment_succeeded",
    ].includes(event.type || "")
  )
    return Response.json({ received: true });
  const session = event.data?.object;
  const id = session?.metadata?.purchase_id;
  const owner = session?.metadata?.owner;
  ensure(
    id &&
      z.string().uuid().safeParse(id).success &&
      owner &&
      owner.length < 200,
    "Invalid purchase event.",
    400,
  );
  const store = new PostgresStore(owner);
  await store.transaction(async () => {
    const row = (
      await store.query(
        "SELECT stripe_checkout_session_id FROM lux_prepaid_purchases WHERE id=$1 AND owner=$2",
        [id, owner],
      )
    ).rows[0];
    ensure(
      row?.stripe_checkout_session_id === session?.id,
      "Unknown purchase session.",
      400,
    );
    await releaseCredits(store, id);
  });
  return Response.json({ received: true });
}
