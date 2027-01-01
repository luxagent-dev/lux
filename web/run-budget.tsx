import { Readout } from "./uiarc/animated-counter/animated-counter";
import { PauseIcon } from "./icons.tsx";
import { useState, type FormEvent } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { ControlTooltip, LocalDate } from "./ui.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";
import type { Run } from "../src/domain.ts";
import type { CostReport, RequestFn } from "./model.ts";
import { budgetSessionAvailable } from "../src/run-limits.ts";
import { runCostLimit } from "../src/run-limits.ts";

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export function PauseButton({ onClick }: { onClick: () => void }) {
  return (
    <ControlTooltip label="Pause">
      <Button
        variant="secondary"
        shape="square"
        className="run-pause-button"
        aria-label="Pause"
        onClick={onClick}
        icon={<PauseIcon />}
      />
    </ControlTooltip>
  );
}

export function RunBudgetRecovery({
  readOnly,
  run,
  cost,
  request,
  refresh,
  control,
  startNew,
}: {
  readOnly?: boolean;
  run: Run;
  cost?: CostReport;
  request: RequestFn;
  refresh: () => Promise<unknown>;
  control: (command: string) => Promise<void>;
  startNew: () => void;
}) {
  const [dialog, setDialog] = useState<"increase" | "edit">();
  const limit = runCostLimit(run);
  const live = budgetSessionAvailable(run);
  const pending = !!run.budgetResume;
  const running = ["running", "verifying", "queued", "pausing"].includes(
    run.state,
  );
  const ready = !!run.budgetPause && limit > run.budgetPause.maxCostCents;
  const unknown = !cost || cost.meteringUnknown || cost.status === "incomplete";
  const spentCents = (cost?.totalEstimatedMicros ?? 0) / 10000;
  const updating = unknown || (cost?.status === "pending" && spentCents === 0);
  return (
    <>
      <section className="budget-recovery" aria-label="Run budget">
        <div className="budget-recovery-heading">
          <div>
            <h2>
              {pending
                ? "Continuing the saved session…"
                : running
                  ? "Looking for bugs"
                  : !live
                    ? "Session expired"
                    : ready
                      ? "Ready to continue"
                      : "Budget reached"}
            </h2>
            {run.budgetPause && live ? (
              <p>
                Session saved until{" "}
                <LocalDate value={run.budgetPause.expiresAt} />.
              </p>
            ) : running ? null : (
              <p>The saved session is no longer available.</p>
            )}
          </div>
          <div className="budget-recovery-action">
            {readOnly ? null : running ? (
              run.state === "running" || run.state === "verifying" ? (
                <PauseButton onClick={() => void control("pause")} />
              ) : null
            ) : !live ? (
              <Button
                variant="secondary"
                className="primary-action"
                onClick={startNew}
              >
                Start a new run
              </Button>
            ) : (
              <Button
                variant="secondary"
                className="primary-action"
                disabled={pending}
                aria-busy={pending}
                onClick={() =>
                  ready ? void control("resume") : setDialog("increase")
                }
              >
                {pending
                  ? "Continuing…"
                  : ready
                    ? "Continue"
                    : "Increase budget and continue"}
              </Button>
            )}
          </div>
        </div>
        <div className="budget-recovery-amounts">
          <p>
            {updating ? (
              "Updating estimated cost…"
            ) : (
              <>
                <strong>
                  <Readout value={spentCents} text={dollars(spentCents)} />
                </strong>{" "}
                estimated cost
              </>
            )}
          </p>
          <div>
            Total budget{" "}
            <span>
              <Readout value={limit} text={dollars(limit)} />
            </span>
            {!readOnly && live && !pending ? (
              <Button variant="ghost" onClick={() => setDialog("edit")}>
                Change
              </Button>
            ) : null}
          </div>
        </div>
        {!updating ? (
          <div
            className="budget-recovery-meter"
            role="meter"
            aria-label="Estimated spending against total budget"
            aria-valuemin={0}
            aria-valuemax={limit}
            aria-valuenow={Math.min(limit, spentCents)}
          >
            <div
              style={{ width: `${Math.min(100, (spentCents / limit) * 100)}%` }}
            />
          </div>
        ) : null}
        {run.error ? (
          <p className="error-text" role="alert">
            {run.error}
          </p>
        ) : null}
      </section>
      {!readOnly && dialog ? (
        <RunBudgetDialog
          run={run}
          cost={cost}
          editOnly={dialog === "edit"}
          request={request}
          refresh={refresh}
          close={() => setDialog(undefined)}
        />
      ) : null}
    </>
  );
}

function RunBudgetDialog({
  run,
  cost,
  editOnly,
  request,
  refresh,
  close,
}: {
  run: Run;
  cost?: CostReport;
  editOnly: boolean;
  request: RequestFn;
  refresh: () => Promise<unknown>;
  close: () => void;
}) {
  const [expected] = useState(() => runCostLimit(run));
  const [value, setValue] = useState(() =>
    (Math.max(expected * 2, 50) / 100).toFixed(2),
  );
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const cents = Math.round(Number(value) * 100);
  const spending =
    cost && !cost.meteringUnknown ? cost.totalEstimatedMicros / 10000 : null;
  const valid =
    Number.isFinite(cents) &&
    cents >= expected &&
    cents > (run.budgetPause?.maxCostCents ?? expected) &&
    cents <= 100000 &&
    (spending === null || cents > spending);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !valid) return;
    setBusy(true);
    setError("");
    try {
      await request(`/api/runs/${run.id}/budget`, "POST", {
        requestId,
        expectedMaxCostCents: expected,
        maxCostCents: cents,
        resume: !editOnly,
      });
      await refresh();
      close();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not update the budget.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog.Root
      open
      disablePointerDismissal={busy}
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogFrame
        id="run-budget-dialog"
        title={editOnly ? "Change budget" : "Increase budget and continue"}
        description={editOnly ? undefined : "Pick up where this run paused."}
        closeDisabled={busy}
        onClose={() => {
          if (!busy) close();
        }}
        footer={
          <>
            <Button variant="secondary" disabled={busy} onClick={close}>
              Cancel
            </Button>
            <Button
              variant="secondary"
              className="primary-action"
              type="submit"
              form="run-budget-form"
              aria-busy={busy}
              disabled={busy || !valid}
            >
              {busy
                ? "Saving…"
                : editOnly
                  ? "Save budget"
                  : "Set budget and continue"}
            </Button>
          </>
        }
      >
        <form id="run-budget-form" onSubmit={(event) => void submit(event)}>
          <dl className="budget-recovery-context">
            <div>
              <dt>Estimated cost so far</dt>
              <dd>
                {spending === null ||
                (cost?.status === "pending" && spending === 0)
                  ? "Updating…"
                  : dollars(spending)}
              </dd>
            </div>
            <div>
              <dt>Current total budget</dt>
              <dd>{dollars(expected)}</dd>
            </div>
          </dl>
          <Input
            id="run-budget-input"
            label="New total budget ($)"
            type="number"
            inputMode="decimal"
            min={
              Math.max(
                expected,
                (run.budgetPause?.maxCostCents ?? expected) + 1,
              ) / 100
            }
            max={1000}
            step={0.01}
            value={value}
            required
            autoFocus
            readOnly={busy}
            onValueChange={(next) => {
              setValue(next);
              setRequestId(crypto.randomUUID());
              setError("");
            }}
          />
          {valid &&
          spending !== null &&
          !(cost?.status === "pending" && spending === 0) ? (
            <p className="hint budget-available">
              About {dollars(cents - spending)} available to spend after
              continuing.
            </p>
          ) : null}
          {error ? (
            <p className="error-text" role="alert">
              {error}
            </p>
          ) : null}
        </form>
      </DialogFrame>
    </Dialog.Root>
  );
}
