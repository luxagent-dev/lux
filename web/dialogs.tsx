import {
  DEFAULT_MODEL,
  MODEL_IDS,
  MODELS,
  PROVIDERS,
  modelProvider,
  type ModelId,
  type ProviderId,
} from "../src/models.ts";
import { PagedHistory } from "./history.tsx";
import { COST_LIMIT_NOTICE } from "../src/run-cost-copy.ts";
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
  prepaid = false,
  onProgress,
  request,
  close,
}: {
  agentId: string;
  prepaid?: boolean;
  onProgress: (phase: RunStartPhase) => void;
  request: RequestFn;
  close: () => void;
}) {
  const paymentMethod: PaymentMethod = prepaid ? "prepaid" : "customer_key";
  const [result, setResult] = useState<Preflight>();
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let active = true;
    setResult(undefined);
    setError("");
    if (prepaid) {
      setOpen(true);
      onProgress("review");
    }
    const input = prepaid ? { paymentMethod } : {};
    request<Preflight>(`/api/agents/${agentId}/preflight`, "POST", input)
      .then(async (value) => {
        if (!active) return;
        if (!prepaid && value.ready) {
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
  }, [agentId, request, onProgress, prepaid, paymentMethod]);
  const start = async () => {
    setStarting(true);
    onProgress("starting");
    setError("");
    try {
      const run = await request<Run>(
        `/api/agents/${agentId}/runs`,
        "POST",
        prepaid ? { paymentMethod } : {},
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
              ? "Start run"
              : "Cannot start run"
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
              {starting ? "Starting…" : "Start run"}
            </Button>
          </>
        }
      >
        {prepaid ? (
          <section className="setup-section">
            <p>Lux credits pay for model and compute use, plus 30%.</p>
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
              {result.checks
                .filter(
                  (check) =>
                    check.status === "fail" ||
                    (prepaid && check.status === "warning"),
                )
                .map((check) => {
                  return (
                    <div
                      className={`preflight-check ${check.status}`}
                      key={check.label}
                    >
                      <div>
                        <strong>{check.label}</strong>
                        <p>{check.detail}</p>
                      </div>
                    </div>
                  );
                })}
            </div>
            {result.checks.some(
              (check) =>
                check.label === "Account allowance" && check.status === "fail",
            ) && (
              <a href="#usage" onClick={close}>
                View usage and billing
              </a>
            )}
            {prepaid ? (
              <LayerCard className="reservation">
                <strong>Reserved usage</strong>
                <p>{`${result.reservation.minutes} minutes · ${result.reservation.actions} actions`}</p>
                {result.reservation.remainingAfterRun === undefined ? null : (
                  <p>{`${result.reservation.remainingAfterRun} monthly minutes remaining`}</p>
                )}
                {result.reservation.maxCostCents ? (
                  <p>{`${prepaid && paymentMethod === "prepaid" ? "Total run budget" : "Projected cost limit"}: $${(result.reservation.maxCostCents / 100).toFixed(2)}.${prepaid && paymentMethod === "prepaid" ? "" : ` ${COST_LIMIT_NOTICE}`}`}</p>
                ) : null}
              </LayerCard>
            ) : null}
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
  initialProvider,
  request,
  close,
  refresh,
}: {
  initialProvider?: ProviderId;
  model: string;
  request: RequestFn;
  close: () => void;
  refresh: () => Promise<void>;
}) {
  type KeyStatus = {
    configured: boolean;
    validated: boolean;
    updatedAt: string | null;
  };
  const [status, setStatus] = useState<
    | { state: "loading" }
    | { state: "ready"; value: KeyStatus }
    | { state: "error"; message: string }
  >({ state: "loading" });
  const [provider, setProvider] = useState<ProviderId>(
    initialProvider || "openai",
  );
  const endpoint =
    provider === "openai"
      ? "/api/account/openai-key"
      : `/api/account/provider-keys/${provider}`;
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [mutation, setMutation] = useState<"idle" | "saving" | "removing">(
    "idle",
  );
  const [retry, setRetry] = useState(0);
  const saving = mutation !== "idle";
  useEffect(() => {
    let current = true;
    setStatus({ state: "loading" });
    request<KeyStatus>(endpoint)
      .then((value) => {
        if (current) setStatus({ state: "ready", value });
      })
      .catch((cause) => {
        if (current)
          setStatus({
            state: "error",
            message:
              cause instanceof Error
                ? cause.message
                : "Could not load key settings.",
          });
      });
    return () => {
      current = false;
    };
  }, [request, endpoint, retry]);
  const change = async (remove: boolean) => {
    if (saving) return;
    setMutation(remove ? "removing" : "saving");
    setError("");
    try {
      await request(
        endpoint,
        remove ? "DELETE" : "PUT",
        remove ? undefined : { apiKey: key.trim() },
      );
      setKey("");
      close();
      await refresh();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not save key settings.",
      );
    } finally {
      setMutation("idle");
    }
  };
  const description =
    status.state === "loading"
      ? "Loading key status…"
      : status.state === "error"
        ? status.message
        : status.value.configured && !status.value.validated
          ? "Your saved key needs validation."
          : status.value.configured
            ? `Key configured. Last validated: ${status.value.updatedAt ? date(status.value.updatedAt) : "Unknown"}.`
            : `No ${PROVIDERS[provider]} key saved.`;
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
        title="Provider keys"
        description={description}
        onClose={close}
        footer={
          <>
            {status.state === "ready" && status.value.configured ? (
              <Button
                id="remove-openai"
                variant="secondary-destructive"
                disabled={saving}
                onClick={() => void change(true)}
              >
                {mutation === "removing" ? "Removing…" : "Remove key"}
              </Button>
            ) : null}
            <Button
              id="save-openai"
              form="openai-form"
              type="submit"
              disabled={saving || !key.trim()}
            >
              {mutation === "saving" ? "Validating…" : "Validate and save"}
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
          <label className="field">
            <span>Provider</span>
            <select
              aria-label="Provider"
              value={provider}
              disabled={saving}
              onChange={(event) => {
                const next = event.target.value as ProviderId;
                if (next === provider) return;
                setProvider(next);
                setKey("");
                setStatus({ state: "loading" });
                setError("");
              }}
            >
              {Object.entries(PROVIDERS).map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {status.state === "error" ? (
            <Button
              type="button"
              variant="secondary"
              onClick={() => setRetry((value) => value + 1)}
              disabled={saving}
            >
              Retry loading key status
            </Button>
          ) : null}
          <Input
            id="openai-key"
            label={`${PROVIDERS[provider]} API key`}
            type="password"
            disabled={saving}
            required
            autoComplete="off"
            spellCheck={false}
            maxLength={512}
            value={key}
            onValueChange={setKey}
          />
          <p className="hint">
            Usage is billed to your {PROVIDERS[provider]} account.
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

export function TokenDialog({
  operator = false,
  request,
  close,
}: {
  request: RequestFn;
  close: () => void;
  operator?: boolean;
}) {
  const tokenScopes = Object.entries(permissionLabels).filter(
    ([scope]) => scope !== "observe" || operator,
  );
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
        description="Save a new token before closing this window."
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
  const [defaultModel, setDefaultModel] = useState<ModelId>(
    (state.defaultModel as ModelId | undefined) || DEFAULT_MODEL,
  );
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    if (!state.hosted) return;
    const [nextAccount, nextTests] = await Promise.all([
      request<Account>("/api/account"),
      request<CustomerTest[]>("/api/tests"),
    ]);
    setAccount(nextAccount);
    setConcurrent(String(nextAccount.limits.concurrent_runs));
    setMinutes(String(nextAccount.limits.monthly_minutes));
    setRetentionDays(String(nextAccount.evidenceRetention.days));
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
  const saveDefaultModel = async (event: FormEvent) => {
    event.preventDefault();
    setError("");
    try {
      await request("/api/account/launch-defaults", "PATCH", {
        model: defaultModel,
      });
      await refresh();
      notify("Default model saved.");
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not save default model.",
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
            className="workspace-model-form"
            onSubmit={(event) => void saveDefaultModel(event)}
          >
            <h3>Default model</h3>
            <p>
              New agents use this model unless you choose another one. Existing
              agents keep their model. Save a key for the provider before you
              start a run.
            </p>
            <div className="field-row">
              <Select
                label="Default model"
                value={defaultModel}
                onValueChange={(value) => setDefaultModel(value as ModelId)}
                items={Object.fromEntries(
                  MODEL_IDS.map((id) => [
                    id,
                    `${MODELS[id].name} (${PROVIDERS[modelProvider(id)]})`,
                  ]),
                )}
              />
            </div>
            <Button type="submit">Save default model</Button>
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
        <section className="workspace-projects">
          <h3>Projects</h3>
          <div className="record-list">
            <PagedHistory<
              State["projects"][number] & { credentialNames?: string[] }
            >
              kind="project"
              request={request}
              empty={<p>No projects.</p>}
            >
              {(items) =>
                items.map((project) => {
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
                    (
                      project.credentialNames ||
                      state.savedCredentials?.[project.id] ||
                      []
                    ).includes(name),
                  );
                  return (
                    <LayerCard key={project.id} className="record-row">
                      <div>
                        <strong>{project.name}</strong>
                        <p>{project.origin}</p>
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
              }
            </PagedHistory>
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
            label="Total projected cost limit ($)"
            description={COST_LIMIT_NOTICE}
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
    availableUsdMicros: number;
    purchases: { id: string; amount_cents: number; state: string }[];
  }>();
  const [error, setError] = useState("");
  useEffect(() => {
    void request<typeof status>("/api/account/billing")
      .then(setStatus)
      .catch((cause) =>
        setError(
          cause instanceof Error
            ? cause.message
            : "Could not load past credits.",
        ),
      );
  }, [request]);
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogFrame
        id="billing-dialog"
        title="Past credits"
        description="New runs use your OpenAI key."
        onClose={close}
        footer={
          <Button variant="secondary" onClick={close}>
            Close
          </Button>
        }
      >
        {status ? (
          <>
            <p>
              Credit balance: $
              {(status.availableUsdMicros / 1000000).toFixed(2)}
            </p>
            {status.purchases.length ? (
              <ul>
                {status.purchases.map((purchase) => (
                  <li key={purchase.id}>
                    ${(purchase.amount_cents / 100).toFixed(2)} ·{" "}
                    {purchase.state}
                  </li>
                ))}
              </ul>
            ) : (
              <p>No past purchases.</p>
            )}
          </>
        ) : !error ? (
          <p>Loading past credits…</p>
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
