import { useCallback, useEffect, useRef, useState } from "react";
import { Collapsible } from "./ui.tsx";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import type { RequestFn } from "./model.ts";
import type {
  RepairSettings,
  RepairPlan,
  RepairResult,
} from "../src/repair-plan.ts";
import { IconLabelButton, NativeSelect, StatusBadge } from "./ui.tsx";
import { reviewPath } from "../src/review-route.ts";
import {
  SparkleIcon as Sparkles,
  LoadingIcon as LoadingCircle,
  SettingsIcon,
} from "./icons.tsx";
type Status = {
  settings: RepairSettings;
  reviewUrl: string | null;
  attempts: {
    id: string;
    state: string;
    createdAt?: string;
    maxMinutes?: number;
    error?: string;
    publicationPending?: boolean;
    repair: RepairPlan;
    result?: RepairResult;
  }[];
};
// Presentation follows server facts; connection health is independent of run state.
function findingFixPhase(
  status: Status | undefined,
  latest: Status["attempts"][number] | undefined,
) {
  if (!status) return "loading";
  if (latest) {
    const ended = [
      "completed",
      "stopped",
      "failed",
      "blocked",
      "paused",
    ].includes(latest.state);
    if (ended && latest.error) return "ended";
    if (latest.publicationPending) return "publishing";
    if (latest.result && ["completed", "stopped"].includes(latest.state))
      return "draft";
    return ended ? "ended" : "active";
  }
  return status.settings.enabled ? "ready" : "setup";
}
export function Repairs({
  projectId,
  findingId,
  request,
  onChange,
  configure,
}: {
  projectId: string;
  findingId?: string;
  request: RequestFn;
  onChange?: () => void;
  configure?: () => void;
}) {
  const editingSettings = !findingId && !configure;
  const [status, setStatus] = useState<Status>();
  const [settings, setSettings] = useState<RepairSettings>();
  const [installations, setInstallations] = useState<
    { installation_id: number; account_login: string }[]
  >([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [pollError, setPollError] = useState("");
  const [observedAt, setObservedAt] = useState(Date.now);
  const generation = useRef(0);
  const loadVersion = useRef(0);
  const loads = useRef(0);
  const mutating = useRef(false);
  const [costDollars, setCostDollars] = useState<string>();
  const [repositories, setRepositories] = useState<string[]>([]);
  const installationId =
    settings?.installationId || installations[0]?.installation_id;
  useEffect(() => {
    let current = true;
    setRepositories([]);
    if (!editingSettings || !installationId) return;
    void request<{ repositories: { full_name: string }[] }>(
      "/api/reviews/repositories",
      "POST",
      { installationId, page: 1 },
    )
      .then((value) => {
        if (current)
          setRepositories(value.repositories.map((r) => r.full_name));
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [installationId, request, editingSettings]);
  const list = (value: string) =>
    value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  const load = useCallback(async () => {
    const scope = generation.current;
    const version = ++loadVersion.current;
    loads.current++;
    try {
      const value = await request<Status>(`/api/projects/${projectId}/repairs`);
      if (scope !== generation.current || version !== loadVersion.current)
        return;
      setStatus(value);
      setObservedAt(Date.now());
      setSettings((current) => current || value.settings);
      setCostDollars(
        (current) => current ?? (value.settings.maxCostCents / 100).toFixed(2),
      );
      setPollError("");
    } catch (cause) {
      if (scope === generation.current && version === loadVersion.current)
        throw cause;
    } finally {
      loads.current--;
    }
  }, [projectId, request]);
  useEffect(() => {
    let current = true;
    generation.current++;
    setStatus(undefined);
    setBusy(false);
    mutating.current = false;
    setSettings(undefined);
    setCostDollars(undefined);
    setError("");
    setPollError("");
    void load().catch((cause) => {
      if (current)
        setError(
          cause instanceof Error
            ? cause.message
            : "Could not load fix settings.",
        );
    });
    if (editingSettings)
      void request<{ installations: typeof installations }>(
        "/api/deployments/github",
      )
        .then((value) => {
          if (current) setInstallations(value.installations);
        })
        .catch(() => {});
    return () => {
      current = false;
      generation.current++;
    };
  }, [projectId, request, load, editingSettings]);
  const act = async (fn: () => Promise<unknown>) => {
    let reading = false;
    const scope = generation.current;
    mutating.current = true;
    loadVersion.current++;
    setBusy(true);
    setError("");
    try {
      await fn();
      if (scope !== generation.current) return;
      reading = true;
      await load();
      if (scope === generation.current) onChange?.();
    } catch (cause) {
      if (scope === generation.current) {
        const showError = reading ? setPollError : setError;
        showError(
          cause instanceof Error ? cause.message : "Could not update fixes.",
        );
      }
    } finally {
      if (scope === generation.current) {
        mutating.current = false;
        setBusy(false);
      }
    }
  };
  const attempts =
    status?.attempts.filter(
      (a) => !findingId || a.repair.findingId === findingId,
    ) || [];
  const latest = attempts[0];
  const loadFailed = Boolean(findingId && !status && error);
  const canRetry = Boolean(
    findingId &&
    latest &&
    !latest.result &&
    !latest.publicationPending &&
    ["completed", "stopped", "failed", "blocked"].includes(latest.state) &&
    latest.repair.revision < 3,
  );
  const phase = findingFixPhase(status, latest);
  const active = Boolean(
    findingId && (phase === "active" || phase === "publishing"),
  );
  const attemptId = latest?.id;
  useEffect(() => {
    if (!active || pollError) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const scope = generation.current;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void poll(), 5000);
    };
    const poll = async () => {
      if (!current) return;
      if (
        document.visibilityState !== "visible" ||
        mutating.current ||
        loads.current
      ) {
        schedule();
        return;
      }
      try {
        await load();
        if (current) schedule();
      } catch (cause) {
        if (current && scope === generation.current)
          setPollError(
            cause instanceof Error
              ? cause.message
              : "Could not refresh fix status.",
          );
      }
    };
    const visible = () => {
      if (document.visibilityState === "visible") {
        clearTimeout(timer);
        void poll();
      }
    };
    schedule();
    document.addEventListener("visibilitychange", visible);
    return () => {
      current = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [active, attemptId, load, pollError]);
  const elapsed = latest?.createdAt
    ? Math.max(
        0,
        Math.floor((observedAt - Date.parse(latest.createdAt)) / 60000),
      )
    : undefined;
  const heading =
    phase === "draft"
      ? "Draft fix ready"
      : pollError
        ? "Status unavailable"
        : phase === "publishing"
          ? "Publishing draft fix"
          : phase === "active"
            ? "Fix in progress"
            : phase === "ended"
              ? "Fix needs attention"
              : phase === "setup"
                ? "Let Lux draft this fix"
                : "Fix this bug";
  if (findingId && phase === "draft" && latest?.result)
    return (
      <LayerCard className="panel repair-panel finding-fix-panel">
        <h3>{heading}</h3>
        <LinkButton
          className="primary-action fix-primary"
          variant="secondary"
          href={latest.result.url}
          target="_blank"
          rel="noreferrer"
        >
          Open pull request
        </LinkButton>
      </LayerCard>
    );
  if (configure && !findingId)
    return (
      <section className="agent-fix-summary">
        <div className="agent-section-heading">
          <h2>Automatic fixes</h2>
          <div className="agent-section-tools">
            {status ? (
              <span className="sub">
                {status.settings.enabled ? "On" : "Off"}
              </span>
            ) : null}
            <IconLabelButton
              icon={<SettingsIcon />}
              label="Configure fixes"
              aria-label="Configure fixes"
              onClick={configure}
            />
          </div>
        </div>
        {status ? <p>{status.settings.repository}</p> : null}
        {error ? (
          <p role="alert" className="error-text">
            {error}
          </p>
        ) : null}
      </section>
    );
  return (
    <LayerCard
      className={`panel repair-panel${findingId ? " finding-fix-panel" : ""}`}
    >
      {!findingId ? (
        <h3>Automatic fixes</h3>
      ) : !settings ? (
        <h3>Fix this bug</h3>
      ) : null}
      {!findingId && status ? (
        <Button
          variant="secondary"
          disabled={busy}
          onClick={() => void act(async () => {})}
        >
          Refresh fixes
        </Button>
      ) : null}
      {settings ? (
        <div className="fix-settings-disclosure">
          {findingId ? (
            <>
              <div className="fix-heading">
                <h3 aria-live="polite">
                  {active && !pollError ? (
                    <span className="fix-live-indicator">
                      <LoadingCircle size={14} aria-hidden="true" />
                    </span>
                  ) : null}
                  {heading}
                </h3>
                {phase === "ready" ? (
                  <Button
                    variant="ghost"
                    className="fix-settings-trigger"
                    onClick={configure}
                  >
                    Project settings
                  </Button>
                ) : null}
              </div>
              {(phase === "ready" || active) && status ? (
                <dl className="fix-facts">
                  <dt>Repository</dt>
                  <dd>
                    {latest?.repair.repository || status.settings.repository}
                  </dd>
                  {active &&
                  elapsed !== undefined &&
                  Number.isFinite(elapsed) ? (
                    <>
                      <dt>Elapsed time</dt>
                      <dd>
                        {elapsed < 1 ? "Less than 1 min" : `${elapsed} min`}
                      </dd>
                    </>
                  ) : null}
                  <dt>Time limit</dt>
                  <dd>
                    {latest?.maxMinutes ?? status.settings.maxMinutes} min
                  </dd>
                  {phase === "ready" ? (
                    <>
                      <dt>Projected cost limit</dt>
                      <dd>
                        ${(status.settings.maxCostCents / 100).toFixed(2)}
                      </dd>
                    </>
                  ) : null}
                </dl>
              ) : null}
              {phase === "setup" ? (
                <>
                  <p className="fix-setup-copy">
                    Lux writes the change in your repository and opens a draft
                    pull request. Nothing merges until you approve it.
                  </p>
                  <Button
                    variant="secondary"
                    className="primary-action fix-primary"
                    onClick={configure}
                  >
                    <Sparkles size={16} aria-hidden="true" />
                    Set up draft fixes
                  </Button>
                </>
              ) : null}
              {phase === "ready" ? (
                <Button
                  variant="secondary"
                  className="primary-action fix-primary"
                  disabled={busy}
                  onClick={() =>
                    void act(() =>
                      request(`/api/findings/${findingId}/repair`, "POST", {}),
                    )
                  }
                >
                  <Sparkles size={16} aria-hidden="true" />
                  Create draft fix
                </Button>
              ) : null}
              {active && latest ? (
                <LinkButton
                  variant="secondary"
                  className="primary-action fix-primary"
                  href={`#run/${latest.id}`}
                >
                  View progress
                </LinkButton>
              ) : null}
            </>
          ) : null}
          {!findingId ? (
            <form
              className="repair-settings"
              onSubmit={(event) => {
                event.preventDefault();
                void act(() =>
                  request(`/api/projects/${projectId}/repairs`, "PUT", {
                    ...settings,
                    maxCostCents: Math.round(Number(costDollars) * 100),
                    installationId,
                    buildScript: settings.buildScript || undefined,
                  }),
                );
              }}
            >
              <Checkbox
                label="Create draft PRs for new confirmed bugs"
                checked={settings.enabled}
                onCheckedChange={(value) =>
                  setSettings({ ...settings, enabled: value === true })
                }
                disabled={busy}
              />
              {installations.length ? (
                <label className="repair-account">
                  GitHub account
                  <NativeSelect
                    value={String(
                      settings.installationId ||
                        installations[0]?.installation_id ||
                        "",
                    )}
                    onChange={(event) =>
                      setSettings({
                        ...settings,
                        installationId: Number(event.target.value),
                      })
                    }
                  >
                    {installations.map((item) => (
                      <option
                        key={item.installation_id}
                        value={String(item.installation_id)}
                      >
                        {item.account_login}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
              ) : null}
              <label className="repair-account">
                Repository
                <NativeSelect
                  value={settings.repository || ""}
                  onChange={(event) =>
                    setSettings({
                      ...settings,
                      repository: event.target.value || undefined,
                    })
                  }
                >
                  <option value="">Choose a repository</option>
                  {[
                    ...new Set([
                      ...(settings.repository ? [settings.repository] : []),
                      ...repositories,
                    ]),
                  ].map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </NativeSelect>
                <span className="hint">
                  Public repositories only. Fixes run in a hosted sandbox
                  without saved credentials. Up to 3 per day.
                </span>
              </label>
              <Collapsible.Root>
                <Collapsible.DefaultTrigger>
                  Build and checks
                </Collapsible.DefaultTrigger>
                <Collapsible.DefaultPanel>
                  <div className="repair-limits">
                    <Input
                      label="Start script"
                      description="Serves the app on the PORT environment variable."
                      value={settings.startScript}
                      onChange={(event) =>
                        setSettings({
                          ...settings,
                          startScript: event.target.value,
                        })
                      }
                    />
                    <Input
                      label="Build script (optional)"
                      value={settings.buildScript || ""}
                      onChange={(event) =>
                        setSettings({
                          ...settings,
                          buildScript: event.target.value,
                        })
                      }
                    />
                    <Input
                      label="Check scripts"
                      description="Comma-separated. Each must pass after the fix."
                      value={settings.checkScripts.join(", ")}
                      onChange={(event) =>
                        setSettings({
                          ...settings,
                          checkScripts: list(event.target.value),
                        })
                      }
                    />
                    <Input
                      label="Source folders"
                      description="Comma-separated folders the fix may change."
                      value={settings.sourcePaths.join(", ")}
                      onChange={(event) =>
                        setSettings({
                          ...settings,
                          sourcePaths: list(event.target.value),
                        })
                      }
                    />
                  </div>
                </Collapsible.DefaultPanel>
              </Collapsible.Root>
              <div className="repair-limits">
                <Input
                  label="Minutes per fix"
                  type="number"
                  min={1}
                  max={20}
                  value={settings.maxMinutes}
                  onChange={(event) =>
                    setSettings({
                      ...settings,
                      maxMinutes: Number(event.target.value),
                    })
                  }
                />
                <Input
                  label="Projected cost limit per fix (USD)"
                  type="number"
                  min="0.01"
                  max="5"
                  step="0.01"
                  required
                  value={costDollars ?? ""}
                  onChange={(event) => setCostDollars(event.target.value)}
                />
              </div>
              <div className="actions">
                <Button type="submit" variant="secondary" disabled={busy}>
                  Save fix settings
                </Button>
                {!installations.length ? (
                  <a href="/api/integrations/github/start">Connect GitHub</a>
                ) : null}
              </div>
            </form>
          ) : null}
        </div>
      ) : !error ? (
        <p>Loading fix settings…</p>
      ) : null}
      {!findingId &&
      status &&
      ((!latest && findingId && status.settings.enabled) || canRetry) ? (
        <p className="hint">
          {status.settings.maxMinutes}-minute limit · $
          {(status.settings.maxCostCents / 100).toFixed(2)} projected cost limit
        </p>
      ) : null}
      {latest && (!findingId || phase === "ended") ? (
        <div className="repair-result">
          <StatusBadge value={latest.result?.state || latest.state} />
          <a href={`#run/${latest.id}`}>View fix run</a>
          {canRetry ? (
            <Button
              disabled={busy}
              onClick={() =>
                void act(() =>
                  request(`/api/findings/${findingId}/repair`, "POST", {
                    retry: true,
                  }),
                )
              }
            >
              Retry fix
            </Button>
          ) : null}
          {latest.result ? (
            <>
              <a href={latest.result.url} target="_blank" rel="noreferrer">
                PR #{latest.result.number}
              </a>
              <LinkButton
                href={reviewPath(
                  latest.repair.repository,
                  String(latest.result.number),
                )}
              >
                Review fix
              </LinkButton>
            </>
          ) : null}
          {latest.error ? (
            <p role="alert" className="form-error">
              {latest.error}
            </p>
          ) : null}
        </div>
      ) : null}
      {loadFailed ? (
        <div className="fix-status-error">
          <p className="form-error" role="alert">
            Could not load fix status.
          </p>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => void act(async () => {})}
          >
            Retry status
          </Button>
        </div>
      ) : null}
      {pollError ? (
        <div className="fix-status-error">
          <p className="form-error" role="alert">
            {pollError}
          </p>
          <Button
            variant="secondary"
            onClick={() => void act(async () => {})}
            disabled={busy}
          >
            Retry status
          </Button>
        </div>
      ) : null}
      {error && !loadFailed ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </LayerCard>
  );
}
