import { VerifyFixIcon } from "./icons.tsx";
import { VerificationTimeDefault } from "./verification-time-default.tsx";
import { MAX_RUN_MINUTES } from "../src/run-limits.ts";
import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { DialogFrame } from "./ui.tsx";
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

export function VerifyFinding({
  findingId,
  request,
  active = false,
}: {
  findingId: string;
  request: RequestFn;
  active?: boolean;
}) {
  const [open, setOpen] = useState(false);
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
  return (
    <>
      <Button
        variant="ghost"
        icon={<VerifyFixIcon />}
        disabled={active}
        onClick={() => {
          setOpen(true);
          load();
        }}
      >
        Verify
      </Button>
      <Dialog.Root
        open={open}
        onOpenChange={(next) => {
          if (view.state !== "starting") setOpen(next);
        }}
      >
        {open ? (
          <DialogFrame
            id="verify-finding"
            title="Verify this finding"
            closeDisabled={view.state === "starting"}
            onClose={() => {
              if (view.state !== "starting") setOpen(false);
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
                <p>Replay the reported failure on {view.review.target}.</p>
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
                    onClick={() => setOpen(false)}
                  >
                    Cancel
                  </Button>
                  <Button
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
                          setOpen(false);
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
                    {view.state === "starting"
                      ? "Starting…"
                      : "Start verification"}
                  </Button>
                </div>
              </>
            )}
          </DialogFrame>
        ) : null}
      </Dialog.Root>
    </>
  );
}

type Settings = Awaited<ReturnType<typeof verificationStatus>>;
export function VerificationSettings({
  projectId,
  agentId,
  request,
}: {
  projectId: string;
  agentId: string;
  request: RequestFn;
}) {
  const [value, setValue] = useState<Settings>();
  const [autoEnabled, setAutoEnabled] = useState(false);
  const [editing, setEditing] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    setValue(undefined);
    void request<Settings>(`/api/projects/${projectId}/verification`)
      .then((status) => {
        if (current) setValue(status);
      })
      .catch((cause) => {
        if (current)
          setError(
            cause instanceof Error
              ? cause.message
              : "Could not load verification settings.",
          );
      });
    return () => {
      current = false;
    };
  }, [projectId, request]);
  return (
    <section className="verification-settings">
      <h3>Verification</h3>
      {error ? <p role="alert">{error}</p> : null}
      {value ? (
        <>
          <p>
            {value.settings.enabled
              ? `Automatic · ${money(value.remainingCents)} remaining`
              : "On demand"}
          </p>
          <Button
            variant="secondary"
            onClick={() => {
              setAutoEnabled(value.settings.enabled);
              setEditing(true);
            }}
          >
            Edit verification
          </Button>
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
                    onCheckedChange={(checked) =>
                      setAutoEnabled(checked === true)
                    }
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
                    <Button type="submit" disabled={busy}>
                      {busy ? "Saving…" : "Save verification"}
                    </Button>
                  </div>
                </form>
              </DialogFrame>
            ) : null}
          </Dialog.Root>
          <VerificationTimeDefault
            key={agentId}
            agentId={agentId}
            request={request}
          />
        </>
      ) : !error ? (
        <p role="status">Loading verification…</p>
      ) : null}
    </section>
  );
}
