import { ReadError, useRead } from "./read-error.tsx";
import { VerificationTimeDefault } from "./verification-time-default.tsx";
import { availableProviderKeyAlias } from "../src/provider-key-inputs.ts";
import type { SavedProviderKey } from "../src/provider-key-storage.ts";
import { ProviderKeySelect } from "./provider-key-select.tsx";
import { ModelLabel } from "./model-label.tsx";
import {
  DEFAULT_MODEL,
  MODEL_IDS,
  MODELS,
  PROVIDERS,
  modelProvider,
  providerKeyName,
  type ModelId,
  type ProviderId,
} from "../src/models.ts";
import { PagedHistory } from "./history.tsx";
import { COST_LIMIT_NOTICE } from "../src/run-cost-copy.ts";
import { centsText } from "../src/pricing.ts";
import {
  MAX_RUN_MINUTES,
  runCostLimit,
  hasCompleteRunCost,
} from "../src/run-limits.ts";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Loader } from "@cloudflare/kumo/components/loader";
import { Select } from "@cloudflare/kumo/components/select";
import type { Agent, Run, PaymentMethod } from "../src/domain.ts";
type StartResponse = Run | { queued: true; agentId: string };
import type {
  Account,
  CostReport,
  CustomerTest,
  Preflight,
  RequestFn,
  State,
} from "./model.ts";
import { date, navigate } from "./model.ts";
import {
  DialogFrame,
  NativeSelect,
  SettingsSurface,
  type RunStartPhase,
} from "./ui.tsx";

export interface Confirmation {
  title: string;
  description: string;
  action: string;
  destructive?: boolean;
  details?: ReactNode;
  pending?: boolean;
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
              aria-label={
                confirmation.pending ? confirmation.action : undefined
              }
              loading={confirmation.pending}
              onClick={() => close(true)}
            >
              {confirmation.action}
            </Button>
          </>
        }
      >
        {confirmation.details}
      </DialogFrame>
    </Dialog.Root>
  );
}

/** Offered when an agent needs a key nobody saved and credits could pay for a
 * Claude model instead. Nothing changes until the person chooses. */
export function SwitchModelDialog({
  agent,
  model,
  addKey,
  switched,
  request,
  close,
}: {
  agent: Pick<Agent, "id" | "model" | "cronExpression" | "intervalMinutes">;
  model: ModelId;
  addKey?: () => void;
  switched: () => void;
  request: RequestFn;
  close: () => void;
}) {
  const current = agent.model ?? DEFAULT_MODEL;
  const provider = PROVIDERS[modelProvider(current)];
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const change = async () => {
    setSaving(true);
    setError("");
    try {
      await request(`/api/agents/${agent.id}`, "PATCH", { model });
      switched();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not switch the model.",
      );
      setSaving(false);
    }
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
        id="switch-model-dialog"
        title="Use Claude with Lux credits?"
        onClose={close}
        footer={
          <>
            {addKey ? (
              <Button variant="secondary" disabled={saving} onClick={addKey}>
                Add {provider} key
              </Button>
            ) : null}
            <Button
              className="primary-action"
              disabled={saving}
              onClick={() => void change()}
            >
              {saving ? "Switching…" : "Switch to Claude"}
            </Button>
          </>
        }
      >
        <p>
          This agent runs on {MODELS[current].name}, which needs{" "}
          {providerKeyName(modelProvider(current))}. Lux credits only pay for
          Claude.
        </p>
        <p className="hint">
          Switching changes this agent to {MODELS[model].name} for all its runs.
          You review the cost before anything starts.
          {agent.cronExpression || agent.intervalMinutes
            ? " Its schedule won’t use credits until you choose them in the agent’s settings."
            : ""}
        </p>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
      </DialogFrame>
    </Dialog.Root>
  );
}

export function PreflightDialog({
  agentId,
  review = false,
  credits = false,
  preferCredits = false,
  buyCredits,
  onProgress,
  request,
  close,
  queued,
}: {
  agentId: string;
  review?: boolean;
  credits?: boolean;
  preferCredits?: boolean;
  buyCredits?: () => void;
  onProgress: (phase: RunStartPhase) => void;
  request: RequestFn;
  close: () => void;
  queued: () => void;
}) {
  const finish = (started: StartResponse) => {
    close();
    if ("queued" in started) {
      queued();
      navigate(`agent/${agentId}`);
    } else navigate(`run/${started.id}`);
  };
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>(
    credits && preferCredits ? "prepaid" : "customer_key",
  );
  const prepaid = paymentMethod === "prepaid";
  const [result, setResult] = useState<Preflight>();
  const [providerKeyId, setProviderKeyId] = useState<string>();
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const [open, setOpen] = useState(false);
  const needsReview = useRef(review || prepaid);
  useEffect(() => {
    let active = true;
    setResult(undefined);
    setError("");
    if (prepaid || review) {
      setOpen(true);
      onProgress("review");
    }
    const input = prepaid
      ? { paymentMethod }
      : providerKeyId
        ? { providerKeyId }
        : {};
    request<Preflight>(`/api/agents/${agentId}/preflight`, "POST", input)
      .then(async (value) => {
        if (!active) return;
        if (!prepaid && !review && !needsReview.current && value.ready) {
          setStarting(true);
          onProgress("starting");
          const started = await request<StartResponse>(
            `/api/agents/${agentId}/runs`,
            "POST",
            value.billingAccount
              ? {
                  providerKeyId: value.billingAccount.id,
                  providerKeyRevision: value.billingAccount.revision,
                }
              : {},
          );
          if (!active) return;
          finish(started);
          return;
        }
        needsReview.current = true;
        setResult(value);
        setOpen(true);
        onProgress("review");
      })
      .catch((cause) => {
        if (active) {
          needsReview.current = true;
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
  }, [
    agentId,
    request,
    onProgress,
    prepaid,
    paymentMethod,
    providerKeyId,
    review,
  ]);
  const start = async () => {
    setStarting(true);
    onProgress("starting");
    setError("");
    try {
      const started = await request<StartResponse>(
        `/api/agents/${agentId}/runs`,
        "POST",
        prepaid
          ? { paymentMethod }
          : result?.billingAccount
            ? {
                providerKeyId: result.billingAccount.id,
                providerKeyRevision: result.billingAccount.revision,
              }
            : {},
      );
      finish(started);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "The agent could not start.",
      );
      const latest = await request<Preflight>(
        `/api/agents/${agentId}/preflight`,
        "POST",
        prepaid
          ? { paymentMethod }
          : result?.billingAccount
            ? { providerKeyId: result.billingAccount.id }
            : {},
      ).catch(() => undefined);
      if (latest) setResult(latest);
    } finally {
      setStarting(false);
      onProgress("review");
    }
  };
  const shortCredits = result?.checks.some(
    (check) => check.label === "Credits" && check.status === "fail",
  );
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
            {prepaid && shortCredits && buyCredits ? (
              <Button onClick={buyCredits}>Buy credits</Button>
            ) : (
              <Button
                id="confirm-start"
                disabled={!result?.ready || starting}
                onClick={() => void start()}
              >
                {starting ? "Starting…" : "Start run"}
              </Button>
            )}
          </>
        }
      >
        {credits ? (
          <label className="model-choice">
            Pay with
            <NativeSelect
              id="payment-method"
              aria-label="Pay with"
              value={paymentMethod}
              disabled={starting}
              onChange={(event) =>
                setPaymentMethod(event.target.value as PaymentMethod)
              }
            >
              <option value="prepaid">Lux credits</option>
              <option value="customer_key">My Anthropic key</option>
            </NativeSelect>
          </label>
        ) : null}
        {prepaid ? <p className="hint">Anthropic’s price plus 30%.</p> : null}
        {!result && !error ? (
          <div className="loading-line">
            <Loader /> Checking the run…
          </div>
        ) : null}
        {result ? (
          <>
            {!prepaid && result.billingAccount ? (
              <>
                <ProviderKeySelect
                  model={result.model}
                  value={providerKeyId || result.billingAccount.id}
                  change={(value) => setProviderKeyId(value || undefined)}
                  request={request}
                  disabled={starting}
                  keys={result.billingAccount.keys}
                  inheritLabel="Use agent setting"
                />
                <p className="hint">
                  Billed through {result.billingAccount.name}.
                </p>
              </>
            ) : null}
            <div className="preflight-list">
              {result.checks
                .filter(
                  (check) =>
                    check.status === "fail" ||
                    (prepaid && check.label === "Credits"),
                )
                .map((check) => {
                  return (
                    <div
                      className={`preflight-check ${check.status}`}
                      key={check.label}
                      data-check={check.label}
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
  model: string;
  initialProvider?: ProviderId;
  request: RequestFn;
  close: () => void;
  refresh: () => Promise<void>;
}) {
  type Catalog = { keys: SavedProviderKey[] };
  const [catalog, setCatalog] = useState<
    | { state: "loading" }
    | { state: "error"; message: string }
    | { state: "ready"; value: Catalog }
  >({ state: "loading" });
  const [provider, setProvider] = useState<ProviderId>(
    initialProvider || "openai",
  );
  const [selection, setSelection] = useState("");
  const [name, setName] = useState<string | null>(null);
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [mutation, setMutation] = useState<
    "idle" | "saving" | "removing" | "defaulting"
  >("idle");
  const [retry, setRetry] = useState(0);
  const busy = mutation !== "idle";
  useEffect(() => {
    let active = true;
    setCatalog({ state: "loading" });
    request<Catalog>("/api/account/provider-keys")
      .then((value) => {
        if (active) setCatalog({ state: "ready", value });
      })
      .catch((cause) => {
        if (active)
          setCatalog({
            state: "error",
            message:
              cause instanceof Error
                ? cause.message
                : "Could not load billing keys.",
          });
      });
    return () => {
      active = false;
    };
  }, [request, retry]);
  const keys =
    catalog.state === "ready"
      ? catalog.value.keys.filter((k) => k.provider === provider)
      : [];
  const selectedId =
    selection || keys.find((k) => k.isDefault)?.id || keys[0]?.id || "__new";
  const selected = keys.find((k) => k.id === selectedId);
  const adding = selectedId === "__new";
  const label = name ?? selected?.name ?? "";
  const alias = adding
    ? availableProviderKeyAlias(
        label,
        keys.map((item) => item.id),
      )
    : "";
  const reset = () => {
    setName(null);
    setKey("");
    setError("");
  };
  const change = async (action: "saving" | "removing" | "defaulting") => {
    if (busy) return;
    setMutation(action);
    setError("");
    try {
      if (action === "defaulting") {
        const value = await request<Catalog>(
          "/api/account/provider-key-default",
          "PUT",
          { provider, id: selectedId },
        );
        setCatalog({ state: "ready", value });
        await refresh();
      } else {
        await request(
          "/api/account/provider-keys",
          action === "removing" ? "DELETE" : "PUT",
          {
            provider,
            id: adding ? alias : selectedId,
            ...(adding && action === "saving" ? { createOnly: true } : {}),
            ...(action === "saving"
              ? { name: label, ...(key.trim() ? { apiKey: key.trim() } : {}) }
              : {}),
          },
        );
        setKey("");
        await refresh();
        close();
      }
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not save billing keys.",
      );
    } finally {
      setMutation("idle");
    }
  };
  return (
    <Dialog.Root
      open
      disablePointerDismissal={busy}
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogFrame
        id="openai-editor"
        title="AI provider keys"
        description={
          catalog.state === "loading"
            ? "Loading key status…"
            : catalog.state === "error"
              ? catalog.message
              : selected
                ? selected.validated
                  ? selected.isDefault
                    ? undefined
                    : "Key validated."
                  : "Your saved key needs validation."
                : `No ${PROVIDERS[provider]} key selected.`
        }
        onClose={close}
        closeDisabled={busy}
        footer={
          <>
            {selected ? (
              <Button
                id="remove-openai"
                variant="secondary-destructive"
                disabled={busy}
                onClick={() => void change("removing")}
              >
                {mutation === "removing" ? "Removing…" : "Remove key"}
              </Button>
            ) : null}
            <Button
              id="save-openai"
              form="openai-form"
              type="submit"
              disabled={
                busy ||
                catalog.state !== "ready" ||
                !label.trim() ||
                (adding && !key.trim())
              }
            >
              {mutation === "saving"
                ? "Saving…"
                : key.trim()
                  ? "Validate and save"
                  : adding
                    ? "Validate and save"
                    : "Save name"}
            </Button>
          </>
        }
      >
        <form
          id="openai-form"
          onSubmit={(event) => {
            event.preventDefault();
            void change("saving");
          }}
        >
          <label className="model-choice">
            Provider
            <NativeSelect
              aria-label="Provider"
              value={provider}
              disabled={busy}
              onChange={(event) => {
                const next = event.target.value as ProviderId;
                if (next === provider) return;
                setProvider(next);
                setSelection("");
                reset();
              }}
            >
              {Object.entries(PROVIDERS).map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </NativeSelect>
          </label>
          {catalog.state === "error" ? (
            <Button
              type="button"
              variant="secondary"
              onClick={() => setRetry((v) => v + 1)}
            >
              Retry loading key status
            </Button>
          ) : null}
          {catalog.state === "ready" ? (
            <>
              <label className="model-choice">
                Saved key
                <NativeSelect
                  aria-label="Saved key"
                  value={selectedId}
                  disabled={busy}
                  onChange={(event) => {
                    setSelection(event.target.value);
                    reset();
                  }}
                >
                  {keys.map((k) => (
                    <option key={k.id} value={k.id}>
                      {k.name}
                      {k.isDefault ? " (default)" : ""}
                    </option>
                  ))}
                  <option value="__new">Add a key</option>
                </NativeSelect>
              </label>
              <Input
                label="Key name"
                value={label}
                maxLength={80}
                disabled={busy}
                required
                onValueChange={setName}
              />
              {adding && label.trim() ? (
                <p className="hint">{`API alias: ${alias}`}</p>
              ) : null}
              <Input
                id="openai-key"
                label={`${PROVIDERS[provider]} API key`}
                type="password"
                value={key}
                required={adding}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                onValueChange={setKey}
              />
              {selected && !selected.isDefault ? (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy || !selected.validated}
                  onClick={() => void change("defaulting")}
                >
                  {mutation === "defaulting"
                    ? "Saving default…"
                    : "Use as default"}
                </Button>
              ) : null}
              <p className="hint">
                Usage is billed to your {PROVIDERS[provider]} account.
              </p>
            </>
          ) : null}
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

export { TokenDialog } from "./token-dialog.tsx";

export function WorkspaceDialog({
  state,
  openProjectFixSettings,
  editProject,
  request,
  close,
  refresh,
  notify,
  confirmChoice,
}: {
  state: State;
  openProjectFixSettings: (projectId: string) => void;
  editProject: (projectId: string) => void;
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
  const canAdmin = !state.permissions || state.permissions.includes("admin");
  const [account, setAccount] = useState<Account>();
  const [tests, setTests] = useState<CustomerTest[]>([]);
  const [concurrent, setConcurrent] = useState("");
  const [monthlyDollars, setMonthlyDollars] = useState("");
  const [retentionDays, setRetentionDays] = useState("30");
  const [limitsPhase, setLimitsPhase] = useState<"idle" | "saving">("idle");
  const [defaultModel, setDefaultModel] = useState<ModelId>(
    (state.defaultModel as ModelId | undefined) || DEFAULT_MODEL,
  );
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    if (!state.hosted || !canAdmin) return;
    const [nextAccount, nextTests] = await Promise.all([
      request<Account>("/api/account"),
      request<CustomerTest[]>("/api/tests"),
    ]);
    setAccount(nextAccount);
    setConcurrent(String(nextAccount.limits.concurrent_runs));
    setMonthlyDollars(String(nextAccount.limits.monthly_cents / 100));
    setRetentionDays(String(nextAccount.evidenceRetention.days));
    setTests(nextTests);
  }, [request, state.hosted, canAdmin]);
  const readError = useRead(load, "Could not load workspace.");
  const saveLimits = async (event: FormEvent) => {
    event.preventDefault();
    if (limitsPhase === "saving") return;
    // Idle -> saving -> idle after the saved account and workspace reload.
    // Keep edits locked until both finish so a stale reload cannot erase them.
    setLimitsPhase("saving");
    setError("");
    try {
      await request("/api/account", "PUT", {
        concurrentRuns: Number(concurrent),
        monthlyCents: Math.round(Number(monthlyDollars) * 100),
      });
      await load();
      await refresh();
      notify("Usage limits saved.");
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not save usage limits.",
      );
    } finally {
      setLimitsPhase("idle");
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
    <SettingsSurface id="workspace-dialog" title="Workspace" close={close}>
      {readError ? (
        <ReadError {...readError} />
      ) : state.hosted && canAdmin && !account ? (
        <p role="status">Loading usage limits…</p>
      ) : null}
      {state.hosted && canAdmin && account ? (
        <form
          id="workspace-form"
          aria-busy={limitsPhase === "saving"}
          onSubmit={(event) => void saveLimits(event)}
        >
          <h3>Usage limits</h3>
          <p>
            {`${centsText(account.usedCents)} spent and ${centsText(account.reservedCents)} held for active runs of your ${centsText(account.limits.monthly_cents)} monthly limit.`}
          </p>
          <div className="field-row">
            <Input
              id="account-concurrent"
              disabled={limitsPhase === "saving"}
              label="Concurrent runs"
              type="number"
              min={1}
              max={account?.allowance.concurrent_runs || 2}
              required
              value={concurrent}
              onValueChange={setConcurrent}
            />
            <Input
              id="account-monthly-limit"
              disabled={limitsPhase === "saving"}
              label="Monthly spending limit ($)"
              type="number"
              min={0.01}
              step={0.01}
              max={(account?.allowance.monthly_cents || 10000) / 100}
              required
              value={monthlyDollars}
              onValueChange={setMonthlyDollars}
            />
          </div>
          <p className="hint">
            Set limits within your account allowance:{" "}
            {centsText(account?.allowance.monthly_cents || 10000)} a month and{" "}
            {account?.allowance.concurrent_runs || 2} concurrent runs. Ask the
            operator for a higher allowance.
          </p>
          <Button type="submit" disabled={limitsPhase === "saving"}>
            Save limits
          </Button>
        </form>
      ) : null}
      {state.hosted && canAdmin ? (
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
              renderValue={(value) => <ModelLabel model={value} />}
              items={Object.fromEntries(
                [
                  ...new Set([
                    defaultModel,
                    ...(state.allowedModels ?? MODEL_IDS),
                  ]),
                ].map((id) => [
                  id,
                  `${MODELS[id].name} (${PROVIDERS[modelProvider(id)]})`,
                ]),
              )}
            >
              {[
                ...new Set([
                  defaultModel,
                  ...(state.allowedModels ?? MODEL_IDS),
                ]),
              ].map((id) => (
                <Select.Option
                  key={id}
                  value={id}
                  disabled={
                    !!state.allowedModels && !state.allowedModels.includes(id)
                  }
                >
                  <ModelLabel model={id} />
                </Select.Option>
              ))}
            </Select>
          </div>
          <Button type="submit">Save default model</Button>
        </form>
      ) : null}
      {canAdmin ? <VerificationTimeDefault request={request} /> : null}
      {state.hosted && canAdmin && account ? (
        <form
          className="workspace-retention-form"
          onSubmit={(event) => void saveRetention(event)}
        >
          <h3>Evidence retention</h3>
          <p>
            Evidence from ended runs is removed after this period. Finding
            summaries stay saved. A shorter period also applies to past runs. A
            longer period cannot restore removed evidence.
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
      {canAdmin ? (
        <section className="workspace-projects">
          <h3>Projects</h3>
          <div className="record-list">
            <PagedHistory<State["projects"][number]>
              kind="project"
              request={request}
              revision={state.revision}
              empty={<p>No projects.</p>}
            >
              {(items) =>
                items.map((project) => {
                  return (
                    <LayerCard key={project.id} className="record-row">
                      <div>
                        <strong>{project.name}</strong>
                        <p>{project.origin}</p>
                      </div>
                      <div className="actions">
                        <Button
                          variant="secondary"
                          onClick={() => editProject(project.id)}
                        >
                          Edit
                        </Button>
                        <Button
                          variant="secondary"
                          onClick={() => openProjectFixSettings(project.id)}
                        >
                          Fix settings
                        </Button>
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
      ) : null}
      {state.hosted && canAdmin && account ? (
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
    </SettingsSurface>
  );
}

export function ContinueRunDialog({
  run,
  cost,
  remainingCents,
  request,
  close,
  done,
}: {
  run: Run;
  cost?: CostReport;
  remainingCents?: number;
  request: RequestFn;
  close: () => void;
  done: () => Promise<void>;
}) {
  const [minutes, setMinutes] = useState("20");
  const [limit, setLimit] = useState(() =>
    (runCostLimit(run) / 100).toFixed(2),
  );
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Earlier attempts are settled, so only the raised limit is held.
  const reservedCents =
    Math.round(Number(limit) * 100) -
    Math.ceil((cost?.totalEstimatedMicros || 0) / 10000);
  const overLimit =
    remainingCents !== undefined && reservedCents > remainingCents;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await request(`/api/runs/${run.id}/continue`, "POST", {
        requestId,
        expectedContinuation: run.continuation?.number || 0,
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
              disabled={busy || !hasCompleteRunCost(cost) || overLimit}
            >
              {busy ? "Starting…" : "Continue run"}
            </Button>
          </>
        }
      >
        <form id="continue-run-form" onSubmit={(event) => void submit(event)}>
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
          {overLimit ? (
            <Banner
              variant="error"
              title={`Only ${centsText(remainingCents)} is left in your monthly spending limit.`}
            />
          ) : null}
          {error ? <Banner variant="error" title={error} /> : null}
        </form>
      </DialogFrame>
    </Dialog.Root>
  );
}

const PURCHASE_STATES: Record<string, string> = {
  pending: "Waiting for payment",
  paid: "Added",
  failed: "Not completed",
};

export function BillingDialog({
  request,
  close,
  returned,
}: {
  request: RequestFn;
  close: () => void;
  returned?: string;
}) {
  const [status, setStatus] = useState<{
    enabled: boolean;
    availableUsdMicros: number;
    minimumCents?: number;
    maximumCents?: number;
    paymentBlocked?: boolean;
    purchases: {
      id: string;
      amount_cents: number;
      state: string;
    }[];
  }>();
  const [error, setError] = useState("");
  const [amount, setAmount] = useState("20");
  const [buying, setBuying] = useState(false);
  const load = useCallback(async () => {
    setStatus(await request<typeof status>("/api/account/billing"));
  }, [request]);
  const readError = useRead(load, "Could not load credits.");
  const min = (status?.minimumCents || 100) / 100;
  const max = (status?.maximumCents || 50000) / 100;
  const buy = async () => {
    const dollars = Number(amount);
    if (!Number.isInteger(dollars) || dollars < min || dollars > max) {
      setError(`Enter a whole dollar amount from $${min} to $${max}.`);
      return;
    }
    setBuying(true);
    setError("");
    try {
      const { url } = await request<{ url: string }>(
        "/api/account/billing/checkout",
        "POST",
        { amountCents: dollars * 100 },
      );
      window.location.assign(url);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not start checkout.",
      );
      setBuying(false);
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
        title="Credits"
        description={
          status?.enabled
            ? "Credits pay for runs on Claude models at Anthropic’s price plus 30%."
            : status
              ? "New runs use your own provider key."
              : undefined
        }
        onClose={close}
        footer={
          status?.enabled ? (
            <>
              <Button variant="secondary" onClick={close}>
                Close
              </Button>
              <Button
                id="buy-credits"
                disabled={buying || status.paymentBlocked}
                onClick={() => void buy()}
              >
                {buying ? "Opening checkout…" : "Buy credits"}
              </Button>
            </>
          ) : (
            <Button variant="secondary" onClick={close}>
              Close
            </Button>
          )
        }
      >
        {returned === "success" ? (
          <Banner variant="default" title="Payment received." />
        ) : null}
        {status ? (
          <>
            <p id="credit-balance">
              Balance: ${(status.availableUsdMicros / 1000000).toFixed(2)}
            </p>
            {status.enabled ? (
              <Input
                label="Amount in dollars"
                type="number"
                inputMode="numeric"
                min={min}
                max={max}
                step={1}
                value={amount}
                disabled={buying || status.paymentBlocked}
                onValueChange={setAmount}
                description={
                  status.paymentBlocked
                    ? "A past payment needs review before you can buy more."
                    : `From $${min} to $${max}.`
                }
              />
            ) : null}
            {status.purchases.length ? (
              <ul className="credit-purchases">
                {status.purchases.map((purchase) => (
                  <li key={purchase.id}>
                    ${(purchase.amount_cents / 100).toFixed(2)} ·{" "}
                    {PURCHASE_STATES[purchase.state] || purchase.state}
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        ) : readError ? (
          <ReadError {...readError} />
        ) : !error ? (
          <p>Loading credits…</p>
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
