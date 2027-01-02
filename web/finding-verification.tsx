import { keptPagesOf, verificationPath } from "./early-reads.ts";
import { ReadError, useRead } from "./read-error.tsx";
import { MAX_RUN_MINUTES } from "../src/run-limits.ts";
import { useCallback, useEffect, useState } from "react";
import { Button } from "./arc/button.tsx";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "./arc/field.tsx";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { SettingsRow } from "./ui.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";
import { projectRepository } from "../src/repository-address.ts";
import type { RequestFn } from "./model.ts";
import type { FixReview } from "../src/fix-check.ts";
import type { Run } from "../src/domain.ts";
import type { verificationStatus } from "../src/verification-settings.ts";
import { navigate } from "./model.ts";

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
type ReviewState =
  | { state: "loading" }
  | { state: "ready" | "starting"; review: FixReview }
  | { state: "error"; message: string };

/** Replays the reported failure. Opened from the finding's menu. */
export function VerifyFindingDialog({
  findingId,
  request,
  close,
}: {
  findingId: string;
  request: RequestFn;
  close: () => void;
}) {
  const [minutes, setMinutes] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [view, setView] = useState<ReviewState>({ state: "loading" });
  const load = (override?: number) => {
    setView({ state: "loading" });
    void request<FixReview>(
      `/api/findings/${findingId}/verify-fix${override === undefined ? "" : `?maxMinutes=${override}`}`,
    )
      .then((review) => {
        setMinutes(String(review.maxMinutes));
        setView({ state: "ready", review });
      })
      .catch((error) =>
        setView({
          state: "error",
          message:
            error instanceof Error
              ? error.message
              : "Could not review verification.",
        }),
      );
  };
  // Reads the limits once, when the dialog opens.
  // oxlint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => load(), []);
  const repository =
    "review" in view && projectRepository({ origin: view.review.target });
  return (
    <Dialog.Root
      open
      onOpenChange={(next) => {
        if (!next && view.state !== "starting") close();
      }}
    >
      <DialogFrame
        id="verify-finding"
        title="Verify this finding"
        closeDisabled={view.state === "starting"}
        onClose={() => {
          if (view.state !== "starting") close();
        }}
      >
        {view.state === "loading" ? (
          <p role="status">Loading verification limits…</p>
        ) : view.state === "error" ? (
          <div role="alert">
            <p>{view.message}</p>
            <Button onClick={() => load()}>Review again</Button>
          </div>
        ) : (
          <>
            <p>
              {repository
                ? `A second agent reads the newest code of ${repository}.`
                : `Replay the reported failure on ${view.review.target}.`}
            </p>
            <dl className="verification-limits">
              <div>
                <dt>Projected cost limit</dt>
                <dd>{money(view.review.maxCostCents || 0)}</dd>
              </div>
            </dl>
            <details
              className="verification-advanced"
              open={advanced}
              onToggle={(event) => setAdvanced(event.currentTarget.open)}
            >
              <summary>Advanced</summary>
              <Input
                label="Time limit (minutes)"
                type="number"
                min={1}
                max={MAX_RUN_MINUTES}
                step={1}
                value={minutes}
                onValueChange={setMinutes}
                disabled={view.state === "starting"}
              />
              {Number(minutes) !== view.review.maxMinutes ? (
                <Button
                  variant="secondary"
                  disabled={
                    !Number.isInteger(Number(minutes)) ||
                    Number(minutes) < 1 ||
                    Number(minutes) > MAX_RUN_MINUTES
                  }
                  onClick={() => load(Number(minutes))}
                >
                  Update review
                </Button>
              ) : null}
            </details>
            <p className="hint">
              Delayed provider usage can exceed the projected limit.
            </p>
            <div className="verification-actions">
              <Button
                variant="secondary"
                disabled={view.state === "starting"}
                onClick={close}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={
                  view.state === "starting" ||
                  Number(minutes) !== view.review.maxMinutes
                }
                onClick={() => {
                  const review = view.review;
                  setView({ state: "starting", review });
                  void request<Run>(
                    `/api/findings/${findingId}/verify-fix`,
                    "POST",
                    {
                      revision: review.revision,
                      maxMinutes: review.maxMinutes,
                    },
                  )
                    .then((run) => {
                      close();
                      navigate(`run/${run.id}`);
                    })
                    .catch((error) =>
                      setView({
                        state: "error",
                        message:
                          error instanceof Error
                            ? error.message
                            : "Could not start verification.",
                      }),
                    );
                }}
              >
                {view.state === "starting" ? "Starting…" : "Start verification"}
              </Button>
            </div>
          </>
        )}
      </DialogFrame>
    </Dialog.Root>
  );
}

type Settings = Awaited<ReturnType<typeof verificationStatus>>;
// The project's verification setting as one row of the agent's settings.
export function VerificationSettings({
  readOnly,
  projectId,
  request,
}: {
  readOnly?: boolean;
  projectId: string;
  request: RequestFn;
}) {
  const path = verificationPath(projectId);
  // The setting shows as last read while it is read again. It cannot be
  // changed until then.
  const [value, setValue] = useState(() =>
    keptPagesOf(request).get<Settings>(path),
  );
  const [current, setCurrent] = useState(false);
  const [autoEnabled, setAutoEnabled] = useState(false);
  const [editing, setEditing] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const load = useCallback(
    async (signal: AbortSignal) => {
      setValue(keptPagesOf(request).get<Settings>(path));
      setCurrent(false);
      const keep = keptPagesOf(request).reading();
      const status = await request<Settings>(path);
      if (!signal.aborted) {
        keep(path, status);
        setValue(status);
        setCurrent(true);
      }
    },
    [path, request],
  );
  const readError = useRead(load, "Could not load verification settings.");
  return (
    <>
      <SettingsRow
        className="verification-settings"
        label="Verification"
        disabled={!value || !current}
        value={
          value ? (
            value.settings.enabled ? (
              `Automatic · ${money(value.remainingCents)} remaining`
            ) : (
              "On demand"
            )
          ) : readError ? null : (
            <span role="status">Loading…</span>
          )
        }
        onClick={
          readOnly
            ? undefined
            : () => {
                if (!value || !current) return;
                setAutoEnabled(value.settings.enabled);
                setError("");
                setEditing(true);
              }
        }
      />
      {readError && (
        <div className="settings-row-error">
          <ReadError {...readError} />
        </div>
      )}
      {value ? (
        <Dialog.Root
          open={editing}
          onOpenChange={(next) => {
            if (!busy) setEditing(next);
          }}
        >
          {editing ? (
            <DialogFrame
              id="verification-settings"
              title="Verification settings"
              closeDisabled={busy}
              onClose={() => {
                if (!busy) setEditing(false);
              }}
            >
              <p>Applies to new findings from every agent in this project.</p>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = new FormData(event.currentTarget);
                  setBusy(true);
                  setError("");
                  void request<Settings>(
                    `/api/projects/${projectId}/verification`,
                    "PUT",
                    {
                      enabled: autoEnabled,
                      maxCostCents: Math.round(
                        Number(form.get("checkLimit")) * 100,
                      ),
                      totalBudgetCents: Math.round(
                        Number(form.get("totalLimit")) * 100,
                      ),
                    },
                  )
                    .then((status) => {
                      setValue(status);
                      setEditing(false);
                    })
                    .catch((cause) =>
                      setError(
                        cause instanceof Error
                          ? cause.message
                          : "Could not save verification settings.",
                      ),
                    )
                    .finally(() => setBusy(false));
                }}
              >
                <Checkbox
                  name="enabled"
                  label="Verify new findings automatically"
                  checked={autoEnabled}
                  onCheckedChange={(checked) => setAutoEnabled(checked)}
                  disabled={busy}
                />
                <label>
                  Projected limit per check ($)
                  <Input
                    name="checkLimit"
                    type="number"
                    min="0.01"
                    max="5"
                    step="0.01"
                    required
                    defaultValue={(value.settings.maxCostCents / 100).toFixed(
                      2,
                    )}
                    disabled={busy}
                  />
                </label>
                <label>
                  Total automatic verification budget ($)
                  <Input
                    name="totalLimit"
                    type="number"
                    min="0.01"
                    max="1000"
                    step="0.01"
                    required
                    defaultValue={(
                      value.settings.totalBudgetCents / 100
                    ).toFixed(2)}
                    disabled={busy}
                  />
                </label>
                <p className="hint">
                  {money(value.reservedCents)} already reserved. Turning
                  verification off and on does not reset this total. Delayed
                  provider usage can exceed projected limits.
                </p>
                {error ? <p role="alert">{error}</p> : null}
                <div className="verification-actions">
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => setEditing(false)}
                  >
                    Cancel
                  </Button>
                  <Button variant="primary" type="submit" disabled={busy}>
                    {busy ? "Saving…" : "Save verification"}
                  </Button>
                </div>
              </form>
            </DialogFrame>
          ) : null}
        </Dialog.Root>
      ) : null}
    </>
  );
}
