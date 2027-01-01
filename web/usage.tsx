import { Readout } from "./uiarc/animated-counter/animated-counter";
import { PROVIDERS } from "../src/models.ts";
import { onPageReturn, pageAttended } from "./attention.ts";
import { WorkspaceBilling } from "./workspace-billing.tsx";
import { centsText } from "../src/pricing.ts";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Collapsible, SpendMeter } from "./ui.tsx";
import { Grid } from "@cloudflare/kumo/components/grid";
import { Input } from "./uiarc/input/input";
import { Button as ArcButton } from "./uiarc/button/button";
import { Table } from "@cloudflare/kumo/components/table";
import { keptReads, useKept } from "./kept-reads.ts";
import {
  dollars,
  exactDollars,
  type AccountCost,
  type RequestFn,
  type State,
} from "./model.ts";

const COSTS = "account-costs";
const monthLabel = (month: string) =>
  new Intl.DateTimeFormat("en", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${month}-01T00:00:00Z`));
const sourceLabels: Record<string, string> = {
  web: "Web",
  api: "API",
  slack: "Slack",
  discord: "Discord",
  schedule: "Schedule",
  deployment: "Deployment",
  unattributed: "Runs without a source",
};
const sourceLabel = (source: string) => sourceLabels[source] || source;

export function UsagePage({
  inline = false,
  state,
  request,
  manageCredits,
  manageLimits,
}: {
  state: State;
  request: RequestFn;
  manageCredits: () => void;
  inline?: boolean;
  manageLimits: () => void;
}) {
  const reads = keptReads(request);
  const costs = useKept<AccountCost>(request, COSTS);
  const [costError, setCostError] = useState("");
  const pending = useRef<Promise<void> | undefined>(undefined);
  const updatedAt = useRef(0);
  const load = useCallback(
    (minAge = 0) => {
      if (pending.current) return pending.current;
      if (Date.now() - updatedAt.current < minAge) return Promise.resolve();
      setCostError("");
      const task = request<AccountCost>("/api/account/costs")
        .then((value) => {
          reads.set(COSTS, value);
          updatedAt.current = Date.now();
        })
        .catch((cause: unknown) =>
          setCostError(
            cause instanceof Error
              ? cause.message
              : "Could not load cost estimates.",
          ),
        )
        .finally(() => {
          pending.current = undefined;
        });
      pending.current = task;
      return task;
    },
    [request, reads],
  );
  useEffect(() => {
    void load();
    const interval = window.setInterval(() => {
      if (pageAttended()) void load(25000);
    }, 60000);
    const stopReturn = onPageReturn(() => void load(25000));
    return () => {
      window.clearInterval(interval);
      stopReturn();
    };
  }, [load]);
  const [threshold, setThreshold] = useState("");
  const [saving, setSaving] = useState(false),
    [saveError, setSaveError] = useState(""),
    [saved, setSaved] = useState(false);
  const savedThreshold = costs?.alert.thresholdCents;
  useEffect(() => {
    if (savedThreshold !== undefined)
      setThreshold(
        savedThreshold === null ? "" : (savedThreshold / 100).toFixed(2),
      );
  }, [savedThreshold]);
  const thresholdCents =
    threshold === "" ? null : Math.round(Number(threshold) * 100);
  const alertChanged =
    savedThreshold !== undefined && thresholdCents !== savedThreshold;
  async function saveAlert(event: FormEvent) {
    event.preventDefault();
    if (saving || !alertChanged) return;
    setSaving(true);
    setSaveError("");
    setSaved(false);
    try {
      const alert = await request<AccountCost["alert"]>(
        "/api/account/cost-alert",
        "PUT",
        { thresholdCents },
      );
      const current = reads.get<AccountCost>(COSTS);
      if (current) reads.set(COSTS, { ...current, alert });
      setSaved(true);
      await load();
    } catch (cause) {
      setSaveError(
        cause instanceof Error
          ? cause.message
          : "Could not save the cost alert.",
      );
    } finally {
      setSaving(false);
    }
  }
  const usage = state.usage;
  const used = usage ? usage.usedCents + usage.reservedCents : 0;
  const monthlyTotal = costs
    ? costs.monthly.modelEstimatedMicros +
      costs.monthly.workerEstimatedMicros +
      costs.monthly.sandboxEstimatedMicros
    : 0;
  return (
    <div
      className="usage-page"
      id="usage-ledger"
      data-usage-ready={!!costs || !!costError || undefined}
    >
      {inline && <h1 id="workspace-settings-title">Usage and billing</h1>}
      <div className="usage-page-heading">
        {usage && <p>{monthLabel(usage.month)}</p>}
        <div className="usage-page-actions">
          {(!state.permissions || state.permissions.includes("admin")) && (
            <Button variant="secondary" onClick={manageLimits}>
              Manage limits
            </Button>
          )}
          {state.prepaid && (
            <Button variant="secondary" onClick={manageCredits}>
              Manage credits
            </Button>
          )}
        </div>
      </div>
      {state.permissions?.includes("billing") ? (
        <WorkspaceBilling request={request} />
      ) : null}
      {usage ? (
        <Grid variant="2up" className="usage-overview">
          <section>
            <SpendMeter
              className="usage-meter"
              label="Monthly spending"
              spent={used}
              limit={usage.monthlyCents}
              value={`${centsText(used)} / ${centsText(usage.monthlyCents)}`}
            />
            {usage.reservedCents > 0 && (
              <p className="hint">
                <Readout
                  value={usage.reservedCents}
                  text={centsText(usage.reservedCents)}
                />{" "}
                held for active runs
              </p>
            )}
          </section>
          <section className="metric">
            <h3 className="metric-label">Active runs</h3>
            <strong>
              <Readout value={usage.activeRuns} /> /{" "}
              <Readout value={usage.concurrentRuns} />
            </strong>
          </section>
        </Grid>
      ) : (
        <p>Usage is not available for this workspace.</p>
      )}
      {costError && (
        <div className="usage-load-error">
          <p role="alert" className="form-error">
            {costError}
          </p>
          <Button variant="secondary" onClick={() => void load()}>
            Retry estimates
          </Button>
        </div>
      )}
      {!costs && !costError && <p role="status">Loading cost estimates…</p>}
      {costs && (
        <Collapsible.Root className="usage-disclosure">
          <Collapsible.DefaultTrigger>
            Cost estimates{" "}
            <span className="usage-estimate-total">
              <Readout value={monthlyTotal} text={dollars(monthlyTotal)} />
            </span>
          </Collapsible.DefaultTrigger>
          <Collapsible.DefaultPanel className="usage-detail-panel cost-summary">
            <div className="usage-cost-content">
              <section className="usage-cost-overview">
                <div className="usage-cost-heading">
                  <h2>{monthLabel(costs.monthly.month)}</h2>
                  <span>
                    <Readout
                      value={monthlyTotal}
                      text={dollars(monthlyTotal)}
                    />
                  </span>
                </div>
                {costs.bySource.sources.length === 0 && (
                  <p className="hint">No recorded runs this month.</p>
                )}
                <Collapsible.Root className="usage-estimate-breakdown">
                  <Collapsible.DefaultTrigger>
                    Estimate breakdown
                  </Collapsible.DefaultTrigger>
                  <Collapsible.DefaultPanel className="usage-estimate-details">
                    <div className="usage-estimate-content">
                      <Table>
                        <Table.Header>
                          <Table.Row>
                            <Table.Head>Use</Table.Head>
                            <Table.Head>Estimate</Table.Head>
                          </Table.Row>
                        </Table.Header>
                        <Table.Body>
                          <Table.Row>
                            <Table.Cell>
                              Model use{" "}
                              <small>
                                {state.prepaid
                                  ? "Lux credits or your provider account"
                                  : "Your provider account"}
                              </small>
                            </Table.Cell>
                            <Table.Cell>
                              <Readout
                                value={costs.monthly.modelEstimatedMicros}
                                text={exactDollars(
                                  costs.monthly.modelEstimatedMicros,
                                )}
                              />
                            </Table.Cell>
                          </Table.Row>
                          <Table.Row>
                            <Table.Cell>
                              Workers <small>Paid by Lux</small>
                            </Table.Cell>
                            <Table.Cell>
                              <Readout
                                value={costs.monthly.workerEstimatedMicros}
                                text={exactDollars(
                                  costs.monthly.workerEstimatedMicros,
                                )}
                              />
                            </Table.Cell>
                          </Table.Row>
                          {costs.monthly.sandboxEstimatedMicros > 0 && (
                            <Table.Row>
                              <Table.Cell>Sandbox use</Table.Cell>
                              <Table.Cell>
                                <Readout
                                  value={costs.monthly.sandboxEstimatedMicros}
                                  text={exactDollars(
                                    costs.monthly.sandboxEstimatedMicros,
                                  )}
                                />
                              </Table.Cell>
                            </Table.Row>
                          )}
                        </Table.Body>
                      </Table>
                      <p className="hint">
                        Estimates for runs started in this UTC month; not
                        invoice charges.
                      </p>
                      {costs.bySource.sources.length > 0 && (
                        <section className="cost-sources">
                          <h3>Use by source</h3>
                          <Table>
                            <Table.Header>
                              <Table.Row>
                                <Table.Head>Source</Table.Head>
                                <Table.Head>Runs</Table.Head>
                                <Table.Head>Estimate</Table.Head>
                              </Table.Row>
                            </Table.Header>
                            <Table.Body>
                              {costs.bySource.sources.map((item) => {
                                const estimate =
                                  item.modelEstimatedMicros +
                                  item.workerEstimatedMicros +
                                  item.sandboxEstimatedMicros;
                                return (
                                  <Table.Row key={item.source}>
                                    <Table.Cell>
                                      {sourceLabel(item.source)}
                                    </Table.Cell>
                                    <Table.Cell>
                                      <Readout value={item.runs} />
                                    </Table.Cell>
                                    <Table.Cell>
                                      <Readout
                                        value={estimate}
                                        text={exactDollars(estimate)}
                                      />
                                    </Table.Cell>
                                  </Table.Row>
                                );
                              })}
                            </Table.Body>
                          </Table>
                        </section>
                      )}
                    </div>
                  </Collapsible.DefaultPanel>
                </Collapsible.Root>
              </section>
              {state.hosted && (
                <form
                  onSubmit={(event) => void saveAlert(event)}
                  className="usage-alert-form"
                >
                  <div className="usage-alert-heading">
                    <h3>Monthly cost alert</h3>
                    <span className="usage-alert-state">
                      {costs.alert.thresholdCents === null ? "Off" : "On"}
                    </span>
                  </div>
                  <p className="usage-help">
                    An alert won’t stop runs. Your monthly spending limit still
                    applies. Clear the amount to turn alerts off.
                  </p>
                  <div className="usage-alert-row">
                    <Input
                      label="Alert threshold (USD)"
                      type="number"
                      min="0.01"
                      max="1000000"
                      step="0.01"
                      value={threshold}
                      disabled={saving}
                      onChange={(event) => {
                        setThreshold(event.target.value);
                        setSaved(false);
                      }}
                    />
                    {alertChanged && (
                      <>
                        <ArcButton
                          size="sm"
                          type="button"
                          variant="ghost"
                          disabled={saving}
                          onClick={() => {
                            setThreshold(
                              savedThreshold == null
                                ? ""
                                : (savedThreshold / 100).toFixed(2),
                            );
                            setSaveError("");
                          }}
                        >
                          Discard
                        </ArcButton>
                        <ArcButton size="sm" type="submit" disabled={saving}>
                          {saving ? "Saving…" : "Save alert"}
                        </ArcButton>
                      </>
                    )}
                  </div>
                  {costs.alert.alertedMonth === `${costs.monthly.month}-01` &&
                    costs.alert.thresholdCents !== null && (
                      <p>
                        Monthly alert reached: $
                        {(costs.alert.thresholdCents / 100).toFixed(2)}.
                      </p>
                    )}
                  {saved && <p role="status">Cost alert saved.</p>}
                  {saveError && (
                    <p role="alert" className="form-error">
                      {saveError}
                    </p>
                  )}
                </form>
              )}
              <Collapsible.Root>
                <Collapsible.DefaultTrigger>
                  Recorded history
                </Collapsible.DefaultTrigger>
                <Collapsible.DefaultPanel className="usage-history">
                  <h3>Across all recorded runs</h3>
                  <dl>
                    <div>
                      <dt>Model provider estimates</dt>
                      <dd>
                        <Readout
                          value={costs.modelEstimatedMicros}
                          text={exactDollars(costs.modelEstimatedMicros)}
                        />
                      </dd>
                    </div>
                    <div>
                      <dt>Worker estimates</dt>
                      <dd>
                        <Readout
                          value={costs.workerEstimatedMicros}
                          text={exactDollars(costs.workerEstimatedMicros)}
                        />
                      </dd>
                    </div>
                  </dl>
                  {(costs.unknownSessions > 0 ||
                    costs.unknownAttempts > 0 ||
                    costs.pendingSessions > 0 ||
                    costs.pendingAttempts > 0) && (
                    <ul>
                      {costs.unknownSessions > 0 && (
                        <li>
                          {costs.unknownSessions} model sessions lack a complete
                          estimate.
                        </li>
                      )}
                      {costs.unknownAttempts > 0 && (
                        <li>
                          {costs.unknownAttempts} worker attempts lack a
                          complete estimate.
                        </li>
                      )}
                      {costs.pendingSessions > 0 && (
                        <li>
                          {costs.pendingSessions} model sessions have pending
                          usage.
                        </li>
                      )}
                      {costs.pendingAttempts > 0 && (
                        <li>
                          {costs.pendingAttempts} worker estimates are still
                          changing.
                        </li>
                      )}
                    </ul>
                  )}
                  {costs.reconciliations.length > 0 && (
                    <section className="cost-reconciliations">
                      <h3>Provider bill records</h3>
                      {costs.reconciliations.map((item) => (
                        <p
                          key={`${item.provider}-${item.period_start}-${item.scope}`}
                        >
                          {item.provider === "fly"
                            ? "Fly"
                            : PROVIDERS[item.provider]}{" "}
                          · {item.scope} · {item.period_start} to{" "}
                          {item.period_end}:{" "}
                          {exactDollars(item.actual_usd_micros)}
                          {item.period_estimated_usd_micros !== null
                            ? ` billed; ${exactDollars(item.period_estimated_usd_micros)} estimated for recorded workers; ${exactDollars(Math.abs(item.unallocated_usd_micros || 0))} ${item.unallocated_usd_micros && item.unallocated_usd_micros < 0 ? "above" : "below"} the bill`
                            : " billed"}
                          {` · Source: ${item.source}`}
                        </p>
                      ))}
                      <p className="hint">
                        Bill records cover a provider scope and period, not a
                        single run.
                      </p>
                    </section>
                  )}
                </Collapsible.DefaultPanel>
              </Collapsible.Root>
            </div>
          </Collapsible.DefaultPanel>
        </Collapsible.Root>
      )}
      <Collapsible.Root className="usage-disclosure">
        <Collapsible.DefaultTrigger>
          How minutes are counted
        </Collapsible.DefaultTrigger>
        <Collapsible.DefaultPanel className="usage-detail-panel">
          <p>
            Each run reserves its time limit plus 10 minutes. After worker
            removal is confirmed, Lux counts elapsed worker time rounded up to a
            minute and releases unused minutes.
          </p>
          <p>
            Older runs without end-time records retain their original
            reservations as used minutes. Minutes are not a bill or a dollar
            estimate.
          </p>
          <p>
            Workers being started or removed count as active. Queued runs also
            use a run slot.
          </p>
        </Collapsible.DefaultPanel>
      </Collapsible.Root>
    </div>
  );
}
