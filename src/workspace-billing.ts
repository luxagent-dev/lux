import * as z from "zod";
import { PostgresStore } from "./postgres.ts";
import { requireAccountNotDeleted } from "./account-status.ts";
import { ensure } from "./domain.ts";
import { stripe } from "./billing.ts";
import { changeAllowance } from "./account-allowances.ts";
import { requireOperator } from "./operator-access.ts";
import { digest } from "./secrets.ts";
import { jsonBody } from "./request-body.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";
import {
  billingBindingInput,
  billingProfileInput,
  billingProfileUpdateInput,
  invoicesQuery,
  projectLimitsUpdateInput,
  projectUsageQuery,
  workspaceAllowanceInput,
} from "./workspace-billing-inputs.ts";
import {
  settingRevision,
  requireSettingRevision,
} from "./setting-revisions.ts";
import { projectLimits, workspaceProjectUsage } from "./project-allowances.ts";
import { recordWorkspaceAudit } from "./workspace-audit-events.ts";
const send = (data: unknown) =>
  Response.json(data, { headers: { "Cache-Control": "no-store" } });
const customerInput = z.object({
  id: z.string(),
  deleted: z.boolean().optional(),
  metadata: z.object({ lux_owner: z.string().optional() }).default({}),
  name: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  invoice_settings: z
    .object({
      custom_fields: z
        .array(z.object({ name: z.string(), value: z.string() }))
        .max(4)
        .nullable()
        .optional(),
    })
    .optional(),
});
async function billingRow(store: PostgresStore) {
  return (
    await store.query(
      "SELECT profile,stripe_customer_id FROM lux_workspace_billing WHERE owner=$1",
      [store.owner],
    )
  ).rows[0];
}
async function customer(owner: string, id: string) {
  const value = customerInput.parse(await stripe<unknown>(`customers/${id}`));
  ensure(
    value.id === id && !value.deleted && value.metadata.lux_owner === owner,
    "The Stripe customer is not bound to this workspace.",
    409,
  );
  return value;
}
async function profileView(store: PostgresStore) {
  const row = await billingRow(store);
  const profile = billingProfileInput.parse(
    row?.profile || { companyName: "", email: "", purchaseOrder: "" },
  );
  return {
    ...profile,
    connected: !!row?.stripe_customer_id,
    revision: settingRevision({
      profile,
      customerId: row?.stripe_customer_id || null,
    }),
  };
}
function query(request: Request) {
  return Object.fromEntries(
    [...new URL(request.url).searchParams].filter(
      ([key]) => key !== "workspace",
    ),
  );
}
export async function workspaceBillingAPI(
  request: Request,
  store: PostgresStore,
  path: string,
) {
  if (
    path === "/api/operator/workspace-billing" ||
    path === "/api/operator/workspace-allowance"
  ) {
    const context = currentWorkspaceRequest();
    ensure(context && !context.company, "Operator access is required.", 403);
    await requireOperator(store, "edit", context.actor);
    ensure(request.method === "PUT", "Method not allowed.", 405);
    const input = path.endsWith("allowance")
      ? workspaceAllowanceInput.parse(await jsonBody(request))
      : billingBindingInput.parse(await jsonBody(request));
    const target = new PostgresStore(input.workspace, store.pool);
    ensure(
      (
        await target.query("SELECT 1 FROM lux_workspaces WHERE owner=$1", [
          target.owner,
        ])
      ).rowCount,
      "Workspace not found.",
      404,
    );
    if ("monthlyCents" in input) {
      const { workspace: _workspace, ...change } = input;
      return send(await changeAllowance(target, context.actor, change));
    }
    const native = input.customerId
      ? await customer(target.owner, input.customerId)
      : undefined;
    return target.transaction(async () => {
      const previous = await billingRow(target);
      const profile = previous?.profile || {
        companyName: native?.name || "",
        email: native?.email || "",
        purchaseOrder:
          native?.invoice_settings?.custom_fields?.find(
            (item) => item.name === "Purchase order",
          )?.value || "",
      };
      await target.query(
        "INSERT INTO lux_workspace_billing(owner,stripe_customer_id,profile,change_reason) VALUES($1,$2,$3,$4) ON CONFLICT(owner) DO UPDATE SET stripe_customer_id=$2,change_reason=$4,updated_at=now()",
        [target.owner, input.customerId, profile, input.reason],
      );
      await recordWorkspaceAudit(target, {
        actor: context.actor,
        action: "workspace.billing.bound",
        resourceId: input.customerId || target.owner,
      });
      return send(await profileView(target));
    });
  }
  if (
    !path.startsWith("/api/workspace/billing") &&
    !path.startsWith("/api/workspace/usage")
  )
    return;
  ensure(
    currentWorkspaceRequest()?.company,
    "Select a company workspace.",
    409,
  );
  if (path === "/api/workspace/usage" && request.method === "GET") {
    const input = projectUsageQuery.parse(query(request));
    return send(await workspaceProjectUsage(store, input.cursor, input.limit));
  }
  const project = path.match(
    /^\/api\/workspace\/usage\/projects\/([a-f0-9-]{36})$/,
  );
  if (project && request.method === "GET") {
    await store.get("project", project[1]!);
    const { limits } = await projectLimits(store, project[1]!);
    return send({ ...limits, revision: settingRevision(limits) });
  }
  if (project && request.method === "PUT") {
    const input = projectLimitsUpdateInput.parse(await jsonBody(request));
    return store.transaction(async () => {
      await store.get("project", project[1]!);
      const { limits } = await projectLimits(store, project[1]!);
      requireSettingRevision(
        limits,
        input.expectedRevision,
        "Project limits changed. Load the latest limits before saving.",
      );
      await store.query(
        "INSERT INTO lux_project_limits(owner,project_id,monthly_cents,concurrent_runs,threshold_cents) VALUES($1,$2,$3,$4,$5) ON CONFLICT(owner,project_id) DO UPDATE SET monthly_cents=$3,concurrent_runs=$4,threshold_cents=$5,checked_at=NULL",
        [
          store.owner,
          project[1],
          input.monthlyCents,
          input.concurrentRuns,
          input.thresholdCents,
        ],
      );
      store.noteAuditResource("project-limits", project[1]!, "update");
      const { expectedRevision: _revision, ...saved } = input;
      return send({ ...saved, revision: settingRevision(saved) });
    });
  }
  if (path === "/api/workspace/billing") {
    if (request.method === "GET") return send(await profileView(store));
    ensure(request.method === "PUT", "Method not allowed.", 405);
    const { expectedRevision, ...profile } = billingProfileUpdateInput.parse(
      await jsonBody(request),
    );
    const binding = await billingRow(store),
      native = binding?.stripe_customer_id
        ? await customer(store.owner, binding.stripe_customer_id)
        : undefined;
    const unchanged = async () => {
      await requireAccountNotDeleted(store);
      const current = await profileView(store);
      ensure(
        current.revision === expectedRevision,
        "Billing details changed. Load the latest details before saving.",
        409,
      );
      const row = native && (await billingRow(store));
      ensure(
        !native || row?.stripe_customer_id === native.id,
        "Billing connection changed. Load the latest details.",
        409,
      );
    };
    // One save at a time asks Stripe. The workspace doesn't wait for it.
    return store.withLock(`billing-details:${store.owner}`, async () => {
      await unchanged();
      if (native) {
        const fields = (native.invoice_settings?.custom_fields || []).filter(
          (item) => item.name !== "Purchase order",
        );
        if (profile.purchaseOrder)
          fields.push({ name: "Purchase order", value: profile.purchaseOrder });
        ensure(
          fields.length <= 4,
          "Stripe has four invoice fields already. Ask billing support to free one for the purchase order.",
          409,
        );
        const form = new URLSearchParams({
          name: profile.companyName,
          email: profile.email,
        });
        if (fields.length)
          fields.forEach((field, index) => {
            form.set(
              `invoice_settings[custom_fields][${index}][name]`,
              field.name,
            );
            form.set(
              `invoice_settings[custom_fields][${index}][value]`,
              field.value,
            );
          });
        else form.set("invoice_settings[custom_fields]", "");
        await stripe(
          `customers/${native.id}`,
          form,
          `lux-profile-${digest(store.owner + native.id + form.toString())}`,
        );
      }
      return store.transaction(async () => {
        await unchanged();
        await store.query(
          "INSERT INTO lux_workspace_billing(owner,profile) VALUES($1,$2) ON CONFLICT(owner) DO UPDATE SET profile=$2,updated_at=now()",
          [store.owner, profile],
        );
        store.noteAuditResource("billing-profile", store.owner, "update");
        return send(await profileView(store));
      });
    });
  }
  if (path === "/api/workspace/billing/invoices" && request.method === "GET") {
    const input = invoicesQuery.parse(query(request)),
      row = await billingRow(store);
    if (!row?.stripe_customer_id)
      return send({ connected: false, invoices: [], nextCursor: null });
    const params = new URLSearchParams({
      customer: row.stripe_customer_id,
      limit: "20",
      ...(input.cursor ? { starting_after: input.cursor } : {}),
    });
    const invoice = z.object({
      id: z.string().regex(/^in_[A-Za-z0-9]+$/),
      customer: z.string(),
      number: z.string().nullable(),
      status: z.string().nullable(),
      currency: z.string().regex(/^[a-z]{3}$/),
      total: z.number().int(),
      amount_paid: z.number().int(),
      due_date: z.number().int().nullable(),
      hosted_invoice_url: z.string().nullable(),
      invoice_pdf: z.string().nullable(),
    });
    // Ask for both together. Nothing is shown unless the customer belongs to
    // this workspace.
    const [bound, listed] = await Promise.allSettled([
      customer(store.owner, row.stripe_customer_id),
      stripe<unknown>(`invoices?${params}`),
    ]);
    if (bound.status === "rejected") throw bound.reason;
    if (listed.status === "rejected") throw listed.reason;
    const result = z
      .object({ data: z.array(invoice).max(20), has_more: z.boolean() })
      .parse(listed.value);
    ensure(
      result.data.every((item) => item.customer === row.stripe_customer_id),
      "Invoice customer mismatch.",
      502,
    );
    const url = (value: string | null) =>
      value && /^https:\/\/(?:[a-zA-Z0-9-]+\.)*stripe\.com\//.test(value)
        ? value
        : null;
    return send({
      connected: true,
      invoices: result.data.map((item) => ({
        id: item.id,
        number: item.number,
        status: item.status,
        currency: item.currency,
        total: item.total,
        amountPaid: item.amount_paid,
        dueDate: item.due_date,
        url: url(item.hosted_invoice_url),
        pdf: url(item.invoice_pdf),
      })),
      nextCursor: result.has_more ? result.data.at(-1)?.id || null : null,
    });
  }
  ensure(false, "Billing operation not found.", 404);
}
