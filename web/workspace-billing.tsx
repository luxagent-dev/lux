import { Readout } from "./uiarc/animated-counter/animated-counter";
import { useEffect, useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Collapsible } from "./ui.tsx";
import { exactDollars } from "./model.ts";
import type { RequestFn } from "./model.ts";
import type {
  BillingProfileView,
  ProjectUsage,
  ProjectLimits,
  WorkspaceUsage,
  WorkspaceInvoices,
  WorkspaceInvoice,
} from "../src/workspace-billing-inputs.ts";
function invoiceAmount(invoice: WorkspaceInvoice) {
  const format = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: invoice.currency.toUpperCase(),
  });
  // Stripe's charge units differ from ISO minor units for ISK, UGX, and MGA.
  // https://docs.stripe.com/currencies#special-cases
  const digits = ["isk", "ugx"].includes(invoice.currency)
    ? 2
    : invoice.currency === "mga"
      ? 0
      : format.resolvedOptions().maximumFractionDigits!;
  return format.format(invoice.total / 10 ** digits);
}
export function WorkspaceBilling({ request }: { request: RequestFn }) {
  const errorRef = useRef<HTMLDivElement>(null);
  const [usage, setUsage] = useState<WorkspaceUsage>(),
    [profile, setProfile] = useState<BillingProfileView>(),
    [invoices, setInvoices] = useState<WorkspaceInvoices>();
  const [error, setError] = useState(""),
    [invoiceError, setInvoiceError] = useState(""),
    [busy, setBusy] = useState(false),
    [saved, setSaved] = useState(false);
  const [editing, setEditing] = useState<ProjectUsage>(),
    [monthlyDollars, setMonthlyDollars] = useState(""),
    [concurrency, setConcurrency] = useState(""),
    [threshold, setThreshold] = useState("");
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView({ block: "nearest" });
  }, [error]);
  const loadUsage = async (cursor?: string) => {
    const page = await request<WorkspaceUsage>(
      `/api/workspace/usage${cursor ? `?cursor=${cursor}` : ""}`,
    );
    setUsage((previous) => ({
      ...page,
      projects: cursor
        ? [...(previous?.projects || []), ...page.projects]
        : page.projects,
    }));
  };
  const loadInvoices = async (cursor?: string) => {
    setInvoiceError("");
    try {
      const page = await request<WorkspaceInvoices>(
        `/api/workspace/billing/invoices${cursor ? `?cursor=${cursor}` : ""}`,
      );
      setInvoices((previous) => ({
        ...page,
        invoices: cursor
          ? [...(previous?.invoices || []), ...page.invoices]
          : page.invoices,
      }));
    } catch (cause) {
      setInvoiceError(
        cause instanceof Error ? cause.message : "Could not load invoices.",
      );
    }
  };
  useEffect(() => {
    void Promise.all([
      loadUsage(),
      request<BillingProfileView>("/api/workspace/billing").then(setProfile),
      loadInvoices(),
    ]).catch((cause) => setError(cause.message));
  }, [request]);
  const act = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Billing update failed.",
      );
    } finally {
      setBusy(false);
    }
  };
  const edit = (project: ProjectUsage) => {
    setEditing(project);
    setMonthlyDollars(
      project.limits.monthlyCents === null
        ? ""
        : (project.limits.monthlyCents / 100).toFixed(2),
    );
    setConcurrency(
      project.limits.concurrentRuns === null
        ? ""
        : String(project.limits.concurrentRuns),
    );
    setThreshold(
      project.limits.thresholdCents === null
        ? ""
        : (project.limits.thresholdCents / 100).toFixed(2),
    );
    setError("");
  };
  return (
    <div className="workspace-finance">
      {error ? (
        <div ref={errorRef}>
          <Banner variant="error">{error}</Banner>
        </div>
      ) : null}
      <Collapsible.Root className="usage-disclosure">
        <Collapsible.DefaultTrigger>Project budgets</Collapsible.DefaultTrigger>
        <Collapsible.Panel className="workspace-finance-panel">
          <p>
            Spending and concurrency limits apply when a run starts. Cost alerts
            notify you and do not stop runs.
          </p>
          {editing ? (
            <form
              className="workspace-billing-form"
              onSubmit={(event) => {
                event.preventDefault();
                void act(async () => {
                  const result = await request<
                    ProjectLimits & { revision: string }
                  >(
                    `/api/workspace/usage/projects/${editing.projectId}`,
                    "PUT",
                    {
                      monthlyCents:
                        monthlyDollars === ""
                          ? null
                          : Math.round(Number(monthlyDollars) * 100),
                      concurrentRuns:
                        concurrency === "" ? null : Number(concurrency),
                      thresholdCents:
                        threshold === ""
                          ? null
                          : Math.round(Number(threshold) * 100),
                      expectedRevision: editing.revision,
                    },
                  );
                  setUsage(
                    (current) =>
                      current && {
                        ...current,
                        projects: current.projects.map((item) =>
                          item.projectId === editing.projectId
                            ? {
                                ...item,
                                limits: {
                                  monthlyCents: result.monthlyCents,
                                  concurrentRuns: result.concurrentRuns,
                                  thresholdCents: result.thresholdCents,
                                },
                                revision: result.revision,
                              }
                            : item,
                        ),
                      },
                  );
                  setEditing(undefined);
                });
              }}
            >
              <h3>{editing.name}</h3>
              <Input
                label="Monthly spending limit (USD)"
                description="Leave blank to follow workspace limits. Zero stops new runs."
                type="number"
                min={0}
                max={1000000}
                step="0.01"
                value={monthlyDollars}
                onValueChange={setMonthlyDollars}
                disabled={busy}
              />
              <Input
                label="Concurrent run limit"
                description="Leave blank to follow workspace limits. Zero stops new runs."
                type="number"
                min={0}
                max={20}
                value={concurrency}
                onValueChange={setConcurrency}
                disabled={busy}
              />
              <Input
                label="Estimated cost alert (USD)"
                description="Leave blank to disable."
                type="number"
                min={0.01}
                max={1000000}
                step="0.01"
                value={threshold}
                onValueChange={setThreshold}
                disabled={busy}
              />
              <div className="actions">
                <Button type="submit" disabled={busy}>
                  Save project limits
                </Button>
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => setEditing(undefined)}
                >
                  Cancel
                </Button>
                {error.includes("Project limits changed") ? (
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void act(async () => {
                        const latest = await request<
                          ProjectLimits & { revision: string }
                        >(`/api/workspace/usage/projects/${editing.projectId}`);
                        edit({
                          ...editing,
                          limits: latest,
                          revision: latest.revision,
                        });
                      })
                    }
                  >
                    Load latest limits
                  </Button>
                ) : null}
              </div>
            </form>
          ) : (
            <>
              <div className="record-list">
                {usage?.projects.map((project) => (
                  <div key={project.projectId} className="record-row">
                    <div>
                      <p>{project.name}</p>
                      <p>
                        <Readout
                          value={project.usedCents * 10000}
                          text={exactDollars(project.usedCents * 10000)}
                        />{" "}
                        charged and{" "}
                        <Readout
                          value={project.reservedCents * 10000}
                          text={exactDollars(project.reservedCents * 10000)}
                        />{" "}
                        held; <Readout value={project.activeRuns} /> active
                        runs.
                      </p>
                      <p>
                        Estimated {exactDollars(project.estimatedMicros)}
                        {project.incomplete
                          ? "; some usage is unavailable or pending."
                          : ""}
                        {project.alertedMonth === usage.month
                          ? "; cost threshold reached this month."
                          : ""}
                      </p>
                    </div>
                    {project.editable ? (
                      <Button disabled={busy} onClick={() => edit(project)}>
                        Edit limits for {project.name}
                      </Button>
                    ) : (
                      <p>Project deleted.</p>
                    )}
                  </div>
                ))}
              </div>
              {!usage ? (
                <p role="status">Loading project budgets…</p>
              ) : !usage.projects.length ? (
                <p>No project usage.</p>
              ) : null}
              <div className="actions">
                <Button
                  disabled={busy}
                  onClick={() => void act(() => loadUsage())}
                >
                  Refresh project usage
                </Button>
                {usage?.nextCursor ? (
                  <Button
                    disabled={busy}
                    onClick={() => void act(() => loadUsage(usage.nextCursor!))}
                  >
                    Load more projects
                  </Button>
                ) : null}
              </div>
            </>
          )}
        </Collapsible.Panel>
      </Collapsible.Root>
      <Collapsible.Root className="usage-disclosure">
        <Collapsible.DefaultTrigger>
          Billing details and invoices
        </Collapsible.DefaultTrigger>
        <Collapsible.Panel className="workspace-finance-panel">
          {profile ? (
            <form
              className="workspace-billing-form"
              onSubmit={(event) => {
                event.preventDefault();
                void act(async () => {
                  const {
                    revision,
                    connected: _connected,
                    ...settings
                  } = profile;
                  setProfile(
                    await request<BillingProfileView>(
                      "/api/workspace/billing",
                      "PUT",
                      { ...settings, expectedRevision: revision },
                    ),
                  );
                  setSaved(true);
                });
              }}
            >
              <Input
                label="Company name"
                value={profile.companyName}
                maxLength={150}
                onValueChange={(companyName) => {
                  setProfile({ ...profile, companyName });
                  setSaved(false);
                }}
                disabled={busy}
              />
              <Input
                label="Billing email"
                type="email"
                value={profile.email}
                onValueChange={(email) => {
                  setProfile({ ...profile, email });
                  setSaved(false);
                }}
                disabled={busy}
              />
              <Input
                label="Purchase order"
                value={profile.purchaseOrder}
                maxLength={140}
                onValueChange={(purchaseOrder) => {
                  setProfile({ ...profile, purchaseOrder });
                  setSaved(false);
                }}
                disabled={busy}
              />
              <p>
                {profile.connected
                  ? "Saving updates future invoice details in Stripe. Issued invoices keep their original details."
                  : "Contact Lux to connect your billing account."}
              </p>
              <div className="actions">
                <Button type="submit" disabled={busy}>
                  Save billing details
                </Button>
                {saved ? <p role="status">Billing details saved.</p> : null}
                {error.includes("Billing details changed") ? (
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void act(async () => {
                        setProfile(
                          await request<BillingProfileView>(
                            "/api/workspace/billing",
                          ),
                        );
                        setSaved(false);
                      })
                    }
                  >
                    Load latest details
                  </Button>
                ) : null}
              </div>
            </form>
          ) : (
            <div>
              <p role="status">
                {error
                  ? "Billing details unavailable."
                  : "Loading billing details…"}
              </p>
              {error ? (
                <Button
                  disabled={busy}
                  onClick={() =>
                    void act(async () =>
                      setProfile(
                        await request<BillingProfileView>(
                          "/api/workspace/billing",
                        ),
                      ),
                    )
                  }
                >
                  Retry billing details
                </Button>
              ) : null}
            </div>
          )}
          <h3>Invoices</h3>
          {invoiceError ? (
            <Banner variant="error">{invoiceError}</Banner>
          ) : null}
          <div className="record-list">
            {invoices?.invoices.map((invoice) => (
              <div className="record-row" key={invoice.id}>
                <div>
                  <p>{invoice.number || invoice.id}</p>
                  <p>
                    {invoiceAmount(invoice)} ·{" "}
                    {invoice.status || "Status unavailable"}
                  </p>
                  {invoice.dueDate ? (
                    <p>
                      Due{" "}
                      {new Date(invoice.dueDate * 1000).toLocaleDateString()}
                    </p>
                  ) : null}
                </div>
                <div className="actions">
                  {invoice.url ? (
                    <a href={invoice.url} target="_blank" rel="noreferrer">
                      View invoice
                    </a>
                  ) : null}
                  {invoice.pdf ? (
                    <a href={invoice.pdf} target="_blank" rel="noreferrer">
                      Download PDF
                    </a>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
          {invoices && !invoices.invoices.length ? <p>No invoices.</p> : null}
          <div className="actions">
            <Button
              disabled={busy}
              onClick={() => void act(() => loadInvoices())}
            >
              Refresh invoices
            </Button>
            {invoices?.nextCursor ? (
              <Button
                disabled={busy}
                onClick={() =>
                  void act(() => loadInvoices(invoices.nextCursor!))
                }
              >
                Load older invoices
              </Button>
            ) : null}
          </div>
        </Collapsible.Panel>
      </Collapsible.Root>
    </div>
  );
}
