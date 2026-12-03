import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Collapsible } from "./ui.tsx";
import { Grid } from "@cloudflare/kumo/components/grid";
import { Input } from "@cloudflare/kumo/components/input";
import { Meter } from "@cloudflare/kumo/components/meter";
import { Table } from "@cloudflare/kumo/components/table";
import {
  dollars,
  exactDollars,
  type AccountCost,
  type RequestFn,
  type State,
} from "./model.ts";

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
  state,
  request,
  manageCredits,
  manageLimits,
}: {
  state: State;
  request: RequestFn;
  manageCredits: () => void;
  manageLimits: () => void;
}) {
  const [costs, setCosts] = useState<AccountCost>();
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
          setCosts(value);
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
    [request],
  );
  useEffect(() => {
    void load();
    const visible = () => {
      if (document.visibilityState === "visible") void load(25000);
    };
    const interval = window.setInterval(visible, 60000);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", visible);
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
      setCosts((current) => current && { ...current, alert });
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
  const used = usage ? usage.usedMinutes + usage.reservedMinutes : 0;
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
      <div className="usage-page-heading">
        {usage && <p>{monthLabel(usage.month)}</p>}
        <div className="usage-page-actions">
          <Button variant="secondary" onClick={manageLimits}>
            Manage limits
          </Button>
          {state.prepaid && (
            <Button variant="secondary" onClick={manageCredits}>
              Manage credits
            </Button>
          )}
        </div>
      </div>
      {usage ? (
        <Grid variant="3up" className="usage-overview">
          <section>
            <Meter
              className="usage-meter"
              label="Monthly minutes"
              value={used}
              max={usage.monthlyMinutes}
              customValue={`${used.toLocaleString("en-US")} / ${usage.monthlyMinutes.toLocaleString("en-US")}`}
              trackClassName="usage-track"
            />
            {usage.reservedMinutes > 0 && (
              <p className="hint">
                {usage.reservedMinutes.toLocaleString("en-US")} minutes reserved
              </p>
            )}
          </section>
          <section className="metric">
            <h3 className="metric-label">Available minutes</h3>
            <strong>{usage.remainingMinutes.toLocaleString("en-US")}</strong>
          </section>
          <section className="metric">
            <h3 className="metric-label">Active workers</h3>
            <strong>
              {usage.activeWorkers} / {usage.concurrentRuns}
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
              {dollars(monthlyTotal)}
            </span>
          </Collapsible.DefaultTrigger>
          <Collapsible.DefaultPanel className="usage-detail-panel cost-summary">
            <div className="usage-cost-content">
              <section className="usage-cost-overview">
                <div className="usage-cost-heading">
                  <h2>{monthLabel(costs.monthly.month)}</h2>
                  <span>{dollars(monthlyTotal)}</span>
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
                                  ? "Credits or your OpenAI account"
                                  : "Your OpenAI account"}
                              </small>
                            </Table.Cell>
                            <Table.Cell>
                              {exactDollars(costs.monthly.modelEstimatedMicros)}
                            </Table.Cell>
                          </Table.Row>
                          <Table.Row>
                            <Table.Cell>
                              Workers <small>Paid by Lux</small>
                            </Table.Cell>
                            <Table.Cell>
                              {exactDollars(
                                costs.monthly.workerEstimatedMicros,
                              )}
                            </Table.Cell>
                          </Table.Row>
                          {costs.monthly.sandboxEstimatedMicros > 0 && (
                            <Table.Row>
                              <Table.Cell>Sandbox use</Table.Cell>
                              <Table.Cell>
                                {exactDollars(
                                  costs.monthly.sandboxEstimatedMicros,
                                )}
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
                              {costs.bySource.sources.map((item) => (
                                <Table.Row key={item.source}>
                                  <Table.Cell>
                                    {sourceLabel(item.source)}
                                  </Table.Cell>
                                  <Table.Cell>{item.runs}</Table.Cell>
                                  <Table.Cell>
                                    {exactDollars(
                                      item.modelEstimatedMicros +
                                        item.workerEstimatedMicros +
                                        item.sandboxEstimatedMicros,
                                    )}
                                  </Table.Cell>
                                </Table.Row>
                              ))}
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
                  <div className="usage-alert-row">
                    <Input
                      label="Alert threshold (USD)"
                      type="number"
                      min="0.01"
                      max="1000000"
                      step="0.01"
                      value={threshold}
                      disabled={saving}
                      onValueChange={(value) => {
                        setThreshold(value);
                        setSaved(false);
                      }}
                    />
                    <Button
                      type="submit"
                      variant="secondary"
                      disabled={saving || !alertChanged}
                    >
                      <span>{saving ? "Saving…" : "Save alert"}</span>
                    </Button>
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
                      <dd>{exactDollars(costs.modelEstimatedMicros)}</dd>
                    </div>
                    <div>
                      <dt>Worker estimates</dt>
                      <dd>{exactDollars(costs.workerEstimatedMicros)}</dd>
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
                          {item.provider === "fly" ? "Fly" : "OpenAI"} ·{" "}
                          {item.scope} · {item.period_start} to{" "}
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
