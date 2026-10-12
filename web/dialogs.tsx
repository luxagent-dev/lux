import {
  MAX_RUN_MINUTES,
  runCostLimit,
  hasCompleteRunCost,
} from "../src/run-limits.ts";
import { permissionLabels } from "../src/customer-permissions.ts";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Loader } from "@cloudflare/kumo/components/loader";
import { Select } from "@cloudflare/kumo/components/select";
import {
  IconCheckOutline18 as CheckCircleIcon,
  IconTriangleWarningOutline18 as WarningCircleIcon,
  IconXmarkOutline18 as XCircleIcon,
} from "nucleo-ui-essential-outline-18";
import type { Run, PaymentMethod } from "../src/domain.ts";
import type {
  Account,
  CostReport,
  CustomerTest,
  Preflight,
  RequestFn,
  State,
  TokenRecord,
} from "./model.ts";
import { date, navigate } from "./model.ts";
import { DialogFrame, type RunStartPhase } from "./ui.tsx";

export interface Confirmation {
  title: string;
  description: string;
  action: string;
  destructive?: boolean;
  resolve: (confirmed: boolean) => void;
}

export function ConfirmDialog({
  confirmation,
  close,
}: {
  confirmation: Confirmation;
  close: (confirmed: boolean) => void;
}) {
  return (
    <Dialog.Root
      open
      role="alertdialog"
      onOpenChange={(open) => {
        if (!open) close(false);
      }}
    >
      <DialogFrame
        id="confirm-dialog"
        title={confirmation.title}
        description={confirmation.description}
        onClose={() => close(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button
              variant={
                confirmation.destructive ? "secondary-destructive" : "secondary"
              }
              className={
                confirmation.destructive ? undefined : "primary-action"
              }
              onClick={() => close(true)}
            >
              {confirmation.action}
            </Button>
          </>
        }
      >
        {confirmation.destructive ? (
          <Banner
            variant="alert"
            title="Review this action before you continue."
          />
        ) : null}
      </DialogFrame>
    </Dialog.Root>
  );
}

export function PreflightDialog({
  agentId,
  paymentChoice = false,
  openKeySettings,
  onProgress,
  request,
  close,
}: {
  agentId: string;
  paymentChoice?: boolean;
  openKeySettings: () => void;
  onProgress: (phase: RunStartPhase) => void;
  request: RequestFn;
  close: () => void;
}) {
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>("prepaid");
  const [result, setResult] = useState<Preflight>();
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let active = true;
    setResult(undefined);
    setError("");
    if (paymentChoice) {
      setOpen(true);
      onProgress("review");
    }
    const input = paymentChoice ? { paymentMethod } : {};
    request<Preflight>(`/api/agents/${agentId}/preflight`, "POST", input)
      .then(async (value) => {
        if (!active) return;
        if (
          !paymentChoice &&
          value.ready &&
          value.checks.every((check) => check.status === "pass")
        ) {
          setStarting(true);
          onProgress("starting");
          const run = await request<Run>(
            `/api/agents/${agentId}/runs`,
            "POST",
            {},
          );
          if (!active) return;
          close();
          navigate(`run/${run.id}`);
          return;
        }
        setResult(value);
        setOpen(true);
        onProgress("review");
      })
      .catch((cause) => {
        if (active) {
          setStarting(false);
          setError(
            cause instanceof Error ? cause.message : "The run check failed.",
          );
          setOpen(true);
          onProgress("review");
        }
      });
    return () => {
      active = false;
    };
  }, [agentId, request, onProgress, paymentChoice, paymentMethod]);
  const start = async () => {
    setStarting(true);
    onProgress("starting");
    setError("");
    try {
      const run = await request<Run>(
        `/api/agents/${agentId}/runs`,
        "POST",
        paymentChoice ? { paymentMethod } : {},
      );
      close();
      navigate(`run/${run.id}`);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "The agent could not start.",
      );
    } finally {
      setStarting(false);
      onProgress("review");
    }
  };
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      disablePointerDismissal={starting}
    >
      <DialogFrame
        id="preflight-dialog"
        title={
          error
            ? "Could not start the run"
            : result?.ready
              ? "Review before starting"
              : "Fix these items to start"
        }
        onClose={close}
        footer={
          <>
            <Button variant="secondary" onClick={close}>
              Cancel
            </Button>
            <Button
              id="confirm-start"
              disabled={!result?.ready || starting}
              onClick={() => void start()}
            >
              {starting ? "Starting…" : "Start agent"}
            </Button>
          </>
        }
      >
        {paymentChoice ? (
          <section className="setup-section">
            <Select
              label="Payment method"
              aria-label="Payment method"
              value={paymentMethod}
              disabled={starting}
              onValueChange={(value) => {
                setResult(undefined);
                setPaymentMethod(value as PaymentMethod);
              }}
              items={{
                prepaid: "Lux credits",
                customer_key: "Use my own OpenAI key",
              }}
            />
            <p>
              {paymentMethod === "prepaid"
                ? "Lux charges your credits for model use, including a 30% markup."
                : "OpenAI bills your account directly. Lux does not add a model markup."}
            </p>
            {paymentMethod === "customer_key" ? (
              <Button
                variant="secondary"
                onClick={openKeySettings}
                disabled={starting}
              >
                Manage OpenAI key
              </Button>
            ) : null}
          </section>
        ) : null}
        {!result && !error ? (
          <div className="loading-line">
            <Loader /> Checking the run…
          </div>
        ) : null}
        {result ? (
          <>
            <div className="preflight-list">
              {result.checks.map((check) => {
                const Icon =
                  check.status === "pass"
                    ? CheckCircleIcon
                    : check.status === "warning"
                      ? WarningCircleIcon
                      : XCircleIcon;
                return (
                  <div
                    className={`preflight-check ${check.status}`}
                    key={check.label}
                  >
                    <Icon />
                    <div>
                      <strong>{check.label}</strong>
                      <p>{check.detail}</p>
                    </div>
                  </div>
                );
              })}
            </div>
            <LayerCard className="reservation">
              <strong>Reserved usage</strong>
              <p>
                {result.reservation.minutes} minutes ·{" "}
                {result.reservation.actions} actions
                {result.reservation.remainingAfterRun === undefined
                  ? ""
                  : ` · ${result.reservation.remainingAfterRun} monthly minutes remaining`}
              </p>
              {result.reservation.maxCostCents ? (
                <p>
                  {paymentChoice && paymentMethod === "prepaid"
                    ? "Total customer limit"
                    : "Projected cost limit"}
                  : ${(result.reservation.maxCostCents / 100).toFixed(2)}.
                  {paymentChoice && paymentMethod === "prepaid"
                    ? " Lux stops when the budget is used."
                    : " Provider usage can arrive late and exceed this estimate before testing stops."}
                </p>
              ) : null}
            </LayerCard>
          </>
        ) : null}
        {error ? (
          <p id="preflight-error" className="form-error" role="alert">
            {error}
          </p>
        ) : null}
      </DialogFrame>
    </Dialog.Root>
  );
}

export function OpenAISettingsDialog({
  request,
  close,
  refresh,
}: {
  request: RequestFn;
  close: () => void;
  refresh: () => Promise<void>;
}) {
  const [status, setStatus] = useState<{
    configured: boolean;
    validated: boolean;
    updatedAt: string | null;
  }>();
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    request<{
      configured: boolean;
      validated: boolean;
      updatedAt: string | null;
    }>("/api/account/openai-key")
      .then(setStatus)
      .catch((cause) =>
        setError(
          cause instanceof Error
            ? cause.message
            : "Could not load key settings.",
        ),
      );
  }, [request]);
  const change = async (remove: boolean) => {
    setSaving(true);
    setError("");
    try {
      await request(
        "/api/account/openai-key",
        remove ? "DELETE" : "PUT",
        remove ? undefined : { apiKey: key },
      );
      setKey("");
      close();
      await refresh();
    } catch (cause) {
      setKey("");
      setError(
        cause instanceof Error ? cause.message : "Could not save key settings.",
      );
    } finally {
      setSaving(false);
    }
  };
  const description = !status
    ? "Loading key status…"
    : status.configured && !status.validated
      ? "OpenAI rejected the saved key or its model access. Stop runs and complete cleanup before saving a valid key."
      : status.configured
        ? `Key configured. Last validated: ${status.updatedAt ? date(status.updatedAt) : "Unknown"}.`
        : "No key saved. Add one to select your own OpenAI account for a run.";
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      disablePointerDismissal={saving}
    >
      <DialogFrame
        id="openai-editor"
        title="Your OpenAI key"
        description={description}
        onClose={close}
        footer={
          <>
            <Button
              id="remove-openai"
              variant="secondary-destructive"
              disabled={!status?.configured || saving}
              onClick={() => void change(true)}
            >
              Remove key
            </Button>
            <Button
              id="save-openai"
              form="openai-form"
              type="submit"
              disabled={saving}
            >
              Validate and save
            </Button>
          </>
        }
      >
        <form
          id="openai-form"
          onSubmit={(event) => {
            event.preventDefault();
            void change(false);
          }}
        >
          <p>
            Use a dedicated OpenAI project key for Lux. Model usage is charged
            to your OpenAI account. Do not use an administrator key. The key
            stays encrypted on the server and is never sent to a worker.
          </p>
          <Input
            id="openai-key"
            label="OpenAI API key"
            type="password"
            required
            autoComplete="off"
            spellCheck={false}
            maxLength={512}
            value={key}
            onValueChange={setKey}
          />
          <p className="hint">
            Validation checks access to gpt-5.6-luna. It does not confirm
            available quota. Stop all runs and wait for cleanup before replacing
            or removing the key.
          </p>
          {error ? (
            <p id="openai-error" className="form-error" role="alert">
              {error}
            </p>
          ) : null}
        </form>
      </DialogFrame>
    </Dialog.Root>
  );
}

const tokenScopes = Object.entries(permissionLabels);

export function TokenDialog({
  request,
  close,
}: {
  request: RequestFn;
  close: () => void;
}) {
  const [tokens, setTokens] = useState<TokenRecord[]>([]);
  const [name, setName] = useState("");
  const [days, setDays] = useState("7");
  const [scopes, setScopes] = useState<string[]>(["read"]);
  const [newToken, setNewToken] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const active = useRef(true);
  const load = useCallback(
    () => request<TokenRecord[]>("/api/tokens").then(setTokens),
    [request],
  );
  useEffect(() => {
    active.current = true;
    void load().catch((cause) =>
      setError(
        cause instanceof Error ? cause.message : "Could not load tokens.",
      ),
    );
    return () => {
      active.current = false;
      setNewToken("");
    };
  }, [load]);
  const create = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const result = await request<{ id: string; token: string }>(
        "/api/tokens",
        "POST",
        { name, expiresInDays: Number(days), scopes },
      );
      if (!active.current) await request(`/api/tokens/${result.id}`, "DELETE");
      else setNewToken(result.token);
      await load();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Token creation failed.",
      );
    } finally {
      setSaving(false);
    }
  };
  const revoke = async (id: string) => {
    await request(`/api/tokens/${id}`, "DELETE");
    await load();
  };
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      disablePointerDismissal={saving}
    >
      <DialogFrame
        id="token-editor"
        title="API tokens"
        description="Tokens act only within your account. Save a new token before closing this window."
        onClose={close}
        wide
      >
        <form id="token-form" onSubmit={(event) => void create(event)}>
          <div className="field-row">
            <Input
              id="token-name"
              label="Token name"
              required
              maxLength={100}
              autoComplete="off"
              value={name}
              onValueChange={setName}
            />
            <Input
              id="token-days"
              label="Expires in days"
              type="number"
              min={1}
              max={90}
              required
              value={days}
              onValueChange={setDays}
            />
          </div>
          <Checkbox.Group
            legend="Permissions"
            value={scopes}
            onValueChange={setScopes}
          >
            {tokenScopes.map(([value, label]) => (
              <Checkbox.Item key={value} value={value} label={label} />
            ))}
          </Checkbox.Group>
          <Button id="create-token" type="submit" disabled={saving}>
            Create token
          </Button>
          {error ? (
            <p id="token-error" className="form-error" role="alert">
              {error}
            </p>
          ) : null}
          <Input
            id="new-token"
            label="New token (shown once)"
            readOnly
            autoComplete="off"
            spellCheck={false}
            value={newToken}
          />
        </form>
        <div id="token-list" className="record-list">
          {tokens.length ? (
            tokens.map((token) => (
              <LayerCard key={token.id} className="record-row">
                <div>
                  <strong>{token.name}</strong>
                  <p>
                    {token.scopes.join(", ")} ·{" "}
                    {token.revoked_at
                      ? "Revoked"
                      : `Expires ${date(token.expires_at)}`}
                  </p>
                </div>
                {!token.revoked_at ? (
                  <Button
                    variant="secondary"
                    onClick={() => void revoke(token.id)}
                  >
                    Revoke
                  </Button>
                ) : null}
              </LayerCard>
            ))
          ) : (
            <p>No tokens.</p>
          )}
        </div>
      </DialogFrame>
    </Dialog.Root>
  );
}

export function WorkspaceDialog({
  state,
  request,
  close,
  refresh,
  notify,
  confirmChoice,
}: {
  state: State;
  request: RequestFn;
  close: () => void;
  refresh: () => Promise<void>;
  notify: (message: string) => void;
  confirmChoice: (
    title: string,
    description: string,
    action: string,
    destructive?: boolean,
  ) => Promise<boolean>;
}) {
  const [account, setAccount] = useState<Account>();
  const [tests, setTests] = useState<CustomerTest[]>([]);
  const [concurrent, setConcurrent] = useState("");
  const [minutes, setMinutes] = useState("");
  const [retentionDays, setRetentionDays] = useState("30");
  const [costThreshold, setCostThreshold] = useState("");
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    if (!state.hosted) return;
    const [nextAccount, nextTests, alert] = await Promise.all([
      request<Account>("/api/account"),
      request<CustomerTest[]>("/api/tests"),
      request<{ thresholdCents: number | null }>("/api/account/cost-alert"),
    ]);
    setAccount(nextAccount);
    setConcurrent(String(nextAccount.limits.concurrent_runs));
    setMinutes(String(nextAccount.limits.monthly_minutes));
    setRetentionDays(String(nextAccount.evidenceRetention.days));
    setCostThreshold(
      alert.thresholdCents === null
        ? ""
        : (alert.thresholdCents / 100).toFixed(2),
    );
    setTests(nextTests);
  }, [request, state.hosted]);
  useEffect(() => {
    void load().catch((cause) =>
      setError(
        cause instanceof Error ? cause.message : "Could not load workspace.",
      ),
    );
  }, [load]);
  const saveLimits = async (event: FormEvent) => {
    event.preventDefault();
    setError("");
    try {
      await request("/api/account", "PUT", {
        concurrentRuns: Number(concurrent),
        monthlyMinutes: Number(minutes),
      });
      await load();
      await refresh();
      notify("Usage limits saved.");
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not save usage limits.",
      );
    }
  };
  const saveRetention = async (event: FormEvent) => {
    event.preventDefault();
    setError("");
    try {
      await request("/api/account/evidence-retention", "PUT", {
        days: Number(retentionDays),
      });
      await load();
      notify("Evidence retention saved.");
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not save evidence retention.",
      );
    }
  };
  const saveCostAlert = async (event: FormEvent) => {
    event.preventDefault();
    setError("");
    try {
      const thresholdCents =
        costThreshold === "" ? null : Math.round(Number(costThreshold) * 100);
      await request("/api/account/cost-alert", "PUT", { thresholdCents });
      await load();
      await refresh();
      notify("Cost alert saved.");
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not save cost alert.",
      );
    }
  };
  const deleteProject = async (id: string, name: string) => {
    if (
      !(await confirmChoice(
        "Delete project?",
        `Delete ${name}? Run history stays saved. Evidence follows your retention setting.`,
        "Delete project",
        true,
      ))
    )
      return;
    await request(`/api/projects/${id}`, "DELETE");
    await refresh();
  };
  const removeCredential = async (projectId: string, name: string) => {
    if (
      !(await confirmChoice(
        "Remove credential?",
        `Remove ${name}?`,
        "Remove credential",
        true,
      ))
    )
      return;
    await request(`/api/projects/${projectId}/credentials`, "DELETE", { name });
    await refresh();
    notify("Credential removed.");
  };
  const cleanup = async (id: string) => {
    if (
      !(await confirmChoice(
        "Request cleanup?",
        "Stop this test and request verified cleanup?",
        "Request cleanup",
      ))
    )
      return;
    await request(`/api/tests/${id}/cleanup`, "POST", {});
    await load();
  };
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogFrame id="workspace-dialog" title="Workspace" onClose={close} wide>
        {state.hosted ? (
          <form
            id="workspace-form"
            onSubmit={(event) => void saveLimits(event)}
          >
            <h3>Usage limits</h3>
            <p>
              {account
                ? `${account.usedMinutes} minutes used and ${account.reservedMinutes} reserved of your ${account.limits.monthly_minutes}-minute monthly limit.`
                : "Loading usage limits…"}
            </p>
            <div className="field-row">
              <Input
                id="account-concurrent"
                label="Concurrent runs"
                type="number"
                min={1}
                max={account?.allowance.concurrent_runs || 2}
                required
                value={concurrent}
                onValueChange={setConcurrent}
              />
              <Input
                id="account-minutes"
                label="Monthly minutes"
                type="number"
                min={1}
                max={account?.allowance.monthly_minutes || 300}
                required
                value={minutes}
                onValueChange={setMinutes}
              />
            </div>
            <p className="hint">
              Set limits within your account allowance:{" "}
              {account?.allowance.monthly_minutes || 300} minutes per month and{" "}
              {account?.allowance.concurrent_runs || 2} concurrent runs. Ask the
              operator for a higher allowance.
            </p>
            <Button type="submit">Save limits</Button>
          </form>
        ) : null}
        {state.hosted ? (
          <form
            className="workspace-retention-form"
            onSubmit={(event) => void saveRetention(event)}
          >
            <h3>Evidence retention</h3>
            <p>
              Evidence from ended runs is removed after this period. Finding
              summaries stay saved. A shorter period also applies to past runs.
              A longer period cannot restore removed evidence.
            </p>
            <div className="field-row">
              <Input
                id="account-retention"
                label="Days after run ends"
                type="number"
                min={1}
                max={365}
                required
                value={retentionDays}
                onValueChange={setRetentionDays}
              />
            </div>
            <Button type="submit">Save retention</Button>
          </form>
        ) : null}
        {state.hosted ? (
          <form onSubmit={(event) => void saveCostAlert(event)}>
            <h3>Monthly cost alert</h3>
            <Input
              id="account-cost-alert"
              label="Alert threshold (USD)"
              type="number"
              min="0.01"
              max="1000000"
              step="0.01"
              value={costThreshold}
              onValueChange={setCostThreshold}
            />
            <p className="hint">
              Leave this blank to turn off the alert. Estimates include model
              and worker use for runs started in the UTC month. Connected
              destinations receive one alert each month. This alert does not
              stop runs.
            </p>
            <Button type="submit">Save cost alert</Button>
          </form>
        ) : null}
        <section className="workspace-projects">
          <h3>Projects</h3>
          <div className="record-list">
            {state.projects.length ? (
              state.projects.map((project) => {
                const agents = state.agents.filter(
                  (agent) => agent.projectId === project.id,
                );
                const configured = [
                  ...new Set(
                    [
                      project.credentialEnv,
                      ...project.mcps.map(
                        (connection) => connection.credentialEnv,
                      ),
                    ].filter(Boolean),
                  ),
                ];
                const credentials = configured.filter((name) =>
                  state.savedCredentials?.[project.id]?.includes(name),
                );
                return (
                  <LayerCard key={project.id} className="record-row">
                    <div>
                      <strong>{project.name}</strong>
                      <p>
                        {project.origin} · {agents.length}{" "}
                        {agents.length === 1 ? "agent" : "agents"}
                      </p>
                    </div>
                    <div className="actions">
                      {state.hosted
                        ? credentials.map((name) => (
                            <Button
                              key={name}
                              variant="secondary"
                              onClick={() =>
                                void removeCredential(project.id, name)
                              }
                            >
                              Remove {name}
                            </Button>
                          ))
                        : null}
                      <Button
                        variant="secondary-destructive"
                        onClick={() =>
                          void deleteProject(project.id, project.name)
                        }
                      >
                        Delete project
                      </Button>
                    </div>
                  </LayerCard>
                );
              })
            ) : (
              <p>No projects.</p>
            )}
          </div>
        </section>
        {state.hosted ? (
          <section className="workspace-projects">
            <h3>Customer tests</h3>
            <div className="record-list">
              {tests.length ? (
                tests.map((test) => (
                  <LayerCard key={test.id} className="record-row">
                    <div>
                      <strong>{test.name}</strong>
                      <p>
                        {test.cleanup_completed_at
                          ? "Cleanup complete"
                          : test.cleanup_requested_at
                            ? "Cleanup in progress"
                            : `Expires ${date(test.expires_at)}`}
                      </p>
                    </div>
                    {test.cleanup_completed_at ? null : (
                      <Button
                        variant="secondary"
                        onClick={() => void cleanup(test.id)}
                      >
                        Request cleanup
                      </Button>
                    )}
                  </LayerCard>
                ))
              ) : (
                <p>No customer test records.</p>
              )}
            </div>
          </section>
        ) : null}
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
      </DialogFrame>
    </Dialog.Root>
  );
}

export function ContinueRunDialog({
  run,
  cost,
  remainingMinutes,
  request,
  close,
  done,
}: {
  run: Run;
  cost?: CostReport;
  remainingMinutes?: number;
  request: RequestFn;
  close: () => void;
  done: () => Promise<void>;
}) {
  const [actions, setActions] = useState("500");
  const [minutes, setMinutes] = useState("20");
  const [limit, setLimit] = useState(() =>
    (runCostLimit(run) / 100).toFixed(2),
  );
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reserved = Number(minutes) + 10;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await request(`/api/runs/${run.id}/continue`, "POST", {
        requestId,
        expectedContinuation: run.continuation?.number || 0,
        additionalActions: Number(actions),
        additionalMinutes: Number(minutes),
        maxCostCents: Math.round(Number(limit) * 100),
      });
      await done();
      close();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Cannot continue this run.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogFrame
        id="continue-run-dialog"
        title="Continue with more allowance"
        onClose={() => {
          if (!busy) close();
        }}
        description="Keep this run's assignment, findings, coverage, and evidence. A new worker will continue unfinished testing. Browser sign-in and temporary credentials must be established again."
        footer={
          <>
            <Button variant="secondary" disabled={busy} onClick={close}>
              Cancel
            </Button>
            <Button
              type="submit"
              form="continue-run-form"
              disabled={
                busy ||
                !hasCompleteRunCost(cost) ||
                (remainingMinutes !== undefined && reserved > remainingMinutes)
              }
            >
              {busy ? "Starting…" : "Continue run"}
            </Button>
          </>
        }
      >
        <form id="continue-run-form" onSubmit={(event) => void submit(event)}>
          <Input
            id="continue-actions"
            label="Additional actions"
            type="number"
            min={1}
            max={1000}
            step={1}
            required
            disabled={busy}
            value={actions}
            onValueChange={(value) => {
              setActions(value);
              setRequestId(crypto.randomUUID());
            }}
          />
          <Input
            id="continue-minutes"
            label="Additional minutes"
            type="number"
            min={1}
            max={MAX_RUN_MINUTES}
            step={1}
            required
            disabled={busy}
            value={minutes}
            onValueChange={(value) => {
              setMinutes(value);
              setRequestId(crypto.randomUUID());
            }}
          />
          <p>
            This reserves {Number.isFinite(reserved) ? reserved : "—"} minutes,
            including 10 minutes for cleanup.{" "}
            {remainingMinutes !== undefined
              ? `${remainingMinutes} account minutes remain.`
              : "Account and platform limits are checked before starting."}
          </p>
          <Input
            id="continue-cost"
            label="Total spending limit ($)"
            type="number"
            min={runCostLimit(run) / 100}
            max={1000}
            step={0.01}
            required
            disabled={busy}
            value={limit}
            onValueChange={(value) => {
              setLimit(value);
              setRequestId(crypto.randomUUID());
            }}
          />
          <p>
            Recorded cost estimate: $
            {((cost?.totalEstimatedMicros ?? 0) / 1000000).toFixed(4)}. The
            total limit includes this amount.
          </p>
          <p>
            Browser background requests also use actions. Model charges use your
            OpenAI key. This action starts one continuation and does not enable
            a schedule.
          </p>
          {error ? <Banner variant="error" title={error} /> : null}
        </form>
      </DialogFrame>
    </Dialog.Root>
  );
}

export function BillingDialog({
  request,
  close,
}: {
  request: RequestFn;
  close: () => void;
}) {
  const [status, setStatus] = useState<{
    enabled: boolean;
    cardPresent: boolean;
    availableUsdMicros: number;
    creditEnd: string;
    purchases: { id: string; amount_cents: number; state: string }[];
  }>();
  const [amount, setAmount] = useState(100);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const refresh = useCallback(() => {
    request<typeof status>("/api/account/billing")
      .then(setStatus)
      .catch((cause) =>
        setError(
          cause instanceof Error ? cause.message : "Could not load billing.",
        ),
      );
  }, [request]);
  useEffect(() => {
    refresh();
  }, [refresh]);
  const checkout = async () => {
    setBusy(true);
    setError("");
    try {
      const result = await request<{ url: string }>(
        "/api/account/billing/checkout",
        "POST",
        { amountCents: amount },
      );
      const url = new URL(result.url);
      if (url.protocol !== "https:" || url.hostname !== "checkout.stripe.com")
        throw new Error("Checkout link is invalid.");
      window.location.assign(result.url);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not start checkout.",
      );
      setBusy(false);
    }
  };
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogFrame
        id="billing-dialog"
        title="Billing and credits"
        description="Add credits before you start a run. Lux charges model use at the OpenAI price plus 30%."
        onClose={close}
        footer={
          <>
            <Button variant="secondary" onClick={close}>
              Close
            </Button>
            <Button
              disabled={!status?.enabled || busy}
              onClick={() => void checkout()}
            >
              {busy
                ? "Opening checkout…"
                : status?.cardPresent
                  ? `Add $${amount / 100} credits`
                  : `Add card and $${amount / 100} credits`}
            </Button>
          </>
        }
      >
        {status?.enabled ? (
          <>
            <p>
              Available credits:{" "}
              <strong>
                ${(status.availableUsdMicros / 1000000).toFixed(2)}
              </strong>
            </p>
            <p>Choose an amount:</p>
            <div className="billing-amounts">
              {[100, 500, 2000].map((cents) => (
                <Button
                  key={cents}
                  variant={amount === cents ? "primary" : "secondary"}
                  onClick={() => setAmount(cents)}
                >
                  ${cents / 100}
                </Button>
              ))}
            </div>
            <p className="hint">
              Each test reserves its budget before it starts. Unused credits
              return after Lux confirms usage.
            </p>
            <p>No automatic recharge.</p>
            {status.purchases.some(
              (purchase) => purchase.state === "pending",
            ) ? (
              <p>
                A payment is pending. Complete Checkout or wait for it to
                expire.
              </p>
            ) : null}
            <Button variant="secondary" onClick={refresh}>
              Refresh balance
            </Button>
          </>
        ) : (
          <p>Loading credit balance…</p>
        )}
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
      </DialogFrame>
    </Dialog.Root>
  );
}
