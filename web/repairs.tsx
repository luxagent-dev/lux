import { keptPagesOf, repairsPath } from "./early-reads.ts";
import { RepairApproval } from "./repair-approval.tsx";
import { useCallback, useEffect, useRef, useState } from "react";
import { readFailure, transientRead } from "./read-error.tsx";
import { PullReference, type PullState } from "./pull-reference.tsx";
import { PullRequestIcon } from "./icons.tsx";
import { Button, LinkButton } from "./arc/button.tsx";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import type { RequestFn } from "./model.ts";
import type {
  RepairSettings,
  RepairPlan,
  RepairResult,
} from "../src/repair-plan.ts";
import { SettingsRow, StatusBadge } from "./ui.tsx";
import { Pending, Placeholder } from "./loading.tsx";
import { FixPlaceholder } from "./repairs-placeholder.tsx";
import { ExpiredReview } from "./expired-review.tsx";
import { reviewPath } from "../src/review-route.ts";
import {
  SparkleIcon as Sparkles,
  LoadingIcon as LoadingCircle,
} from "./icons.tsx";
type Status = {
  forkRepository?: string;
  settings: RepairSettings;
  reviewUrl: string | null;
  attempts: {
    id: string;
    state: string;
    createdAt?: string;
    maxMinutes?: number;
    error?: string;
    published?: boolean;
    reviewExpired?: boolean;
    mergeVerification?: "started" | "waiting_for_deploy" | "unavailable";
    publicationPending?: boolean;
    awaitingApproval?: boolean;
    forkClaimed?: boolean;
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
    if (latest.awaitingApproval && latest.state === "completed")
      return "approval";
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
  readOnly = false,
  revision,
}: {
  /** The person's role may read fixes but not start one. */
  readOnly?: boolean;
  /** Refresh the settings without replacing the button that opened them. */
  revision?: number;
  projectId: string;
  findingId?: string;
  request: RequestFn;
  onChange?: () => void;
  /** Absent when the person's role cannot change the project's fix settings. */
  configure?: () => void;
}) {
  // Fixes show as last read while they are read again. The buttons stay off
  // until then.
  const [status, setStatus] = useState(() =>
    keptPagesOf(request).get<Status>(repairsPath(projectId)),
  );
  const arriving = useRef(Boolean(status));
  const [settings, setSettings] = useState<RepairSettings | undefined>(
    status?.settings,
  );
  // The limits of a kept copy give way to those read now.
  const keptSettings = useRef(settings);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [pollError, setPollError] = useState("");
  const [observedAt, setObservedAt] = useState(Date.now);
  // The setup and settings buttons trade places when fixes are switched
  // on or off. Only follow the replacement if focus was still here.
  const restoreSettings = useRef(false);
  const settingsButton = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    if (restoreSettings.current && document.activeElement === document.body)
      button.focus();
    restoreSettings.current = false;
    return () => {
      restoreSettings.current = document.activeElement === button;
    };
  }, []);
  const generation = useRef(0);
  const loadVersion = useRef(0);
  const loads = useRef(0);
  const mutating = useRef(false);
  const load = useCallback(async () => {
    const scope = generation.current;
    const version = ++loadVersion.current;
    loads.current++;
    try {
      const keep = keptPagesOf(request).reading();
      const value = await request<Status>(repairsPath(projectId));
      if (scope !== generation.current || version !== loadVersion.current)
        return;
      keep(repairsPath(projectId), value);
      setStatus(value);
      setObservedAt(Date.now());
      // Read now: the update below runs later, after the reference is cleared.
      const kept = keptSettings.current;
      keptSettings.current = undefined;
      setSettings((current) =>
        current && current !== kept ? current : value.settings,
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
    // A finding is keyed by its id. Keep its opener mounted during the
    // refresh, but don't start a fix with the previous settings.
    // The copy kept from before stays for the first read only.
    const kept = arriving.current;
    arriving.current = false;
    if (!findingId && !kept) {
      setStatus(undefined);
      setSettings(undefined);
    }
    setBusy(Boolean(findingId) || kept);
    mutating.current = false;
    setError("");
    setPollError("");
    void load()
      .catch((cause) => {
        if (!current) return;
        setStatus(undefined);
        setSettings(undefined);
        setError(
          cause instanceof Error
            ? cause.message
            : "Could not load fix settings.",
        );
      })
      .finally(() => {
        if (current) setBusy(false);
      });
    return () => {
      current = false;
      generation.current++;
    };
  }, [projectId, findingId, request, load, revision]);
  const act = async (fn: () => Promise<unknown>, message = "") => {
    let reading = false;
    const scope = generation.current;
    mutating.current = true;
    loadVersion.current++;
    setBusy(true);
    setError(message);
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
    (!latest.repair.fork || status?.forkRepository) &&
    ["completed", "stopped", "failed", "blocked"].includes(latest.state) &&
    (latest.forkClaimed ||
      latest.repair.revision < (status?.settings.revisionLimit ?? 3)),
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
    phase === "approval"
      ? "Fix ready for review"
      : phase === "draft"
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
  if (
    findingId &&
    phase === "draft" &&
    latest?.result &&
    !latest.repair.fork &&
    (latest.published || latest.mergeVerification)
  )
    return (
      <PublishedFix
        key={[
          latest.id,
          latest.repair.repository,
          latest.result.commit,
          latest.result.number,
          status?.settings.installationId,
        ].join("/")}
        result={latest.result}
        repository={latest.repair.repository}
        merged={!!latest.mergeVerification}
        installationId={status?.settings.installationId}
        request={request}
      />
    );
  if (findingId && phase === "draft" && latest?.result && latest.reviewExpired)
    return (
      <ExpiredFix
        key={latest.id}
        repository={latest.repair.repository}
        number={latest.result.number}
        installationId={status?.settings.installationId}
        request={request}
      />
    );
  if (findingId && phase === "draft" && latest?.result)
    return (
      <LayerCard className="panel repair-panel finding-fix-panel">
        <h3>{heading}</h3>
        <LinkButton
          className="fix-primary"
          variant="secondary"
          href={latest.result.url}
          target="_blank"
          rel="noreferrer"
        >
          Open pull request
        </LinkButton>
      </LayerCard>
    );
  // Setting fixes up is all this could offer, and the role does not allow it.
  if (
    findingId &&
    status &&
    phase === "setup" &&
    !configure &&
    !status.forkRepository &&
    !error
  )
    return null;
  if (configure && !findingId)
    return (
      <SettingsRow
        className="agent-fix-summary"
        label="Automatic fixes"
        onClick={readOnly ? undefined : configure}
        value={
          status ? (
            status.settings.enabled ? (
              [
                status.settings.manualOnly ? "Manual only" : "On",
                status.settings.repository,
              ]
                .filter(Boolean)
                .join(" · ")
            ) : (
              "Off"
            )
          ) : error ? (
            <span role="alert">{error}</span>
          ) : (
            <Pending inline label="Loading automatic fixes">
              <Placeholder width={88} />
            </Pending>
          )
        }
      />
    );
  return (
    <LayerCard
      className={`panel repair-panel${findingId ? " finding-fix-panel" : ""}`}
    >
      {!settings ? <h3>Fix this bug</h3> : null}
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
                {phase === "ready" && configure ? (
                  <Button
                    variant="ghost"
                    className="fix-settings-trigger"
                    ref={settingsButton}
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
              {phase === "approval" && latest && !readOnly && (
                <RepairApproval
                  key={latest.id}
                  request={request}
                  findingId={findingId}
                  runId={latest.id}
                  refresh={(message) => act(async () => {}, message)}
                />
              )}
              {(phase === "setup" || phase === "ready") &&
                !readOnly &&
                status?.forkRepository && (
                  <>
                    <p className="fix-setup-copy">
                      Review the fix before @lux-qa opens a public draft pull
                      request in {status.forkRepository}. Up to{" "}
                      {settings.maxMinutes} min · $
                      {(settings.maxCostCents / 100).toFixed(2)} projected
                      limit.
                    </p>
                    <Button
                      disabled={busy}
                      onClick={() =>
                        void act(() =>
                          request(`/api/findings/${findingId}/repair`, "POST", {
                            publisher: "lux-qa",
                            action: "prepare",
                          }),
                        )
                      }
                    >
                      Prepare fix
                    </Button>
                  </>
                )}
              {phase === "setup" && configure ? (
                <>
                  <p className="fix-setup-copy">
                    Lux writes the change in your repository and opens a draft
                    pull request. Nothing merges until you approve it.
                  </p>
                  <Button
                    variant="secondary"
                    className="fix-primary"
                    ref={settingsButton}
                    onClick={configure}
                  >
                    <Sparkles size={16} aria-hidden="true" />
                    Set up draft fixes
                  </Button>
                </>
              ) : null}
              {phase === "ready" && !readOnly ? (
                <Button
                  variant="secondary"
                  className="fix-primary"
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
                  className="fix-primary"
                  href={`#run/${latest.id}`}
                >
                  View progress
                </LinkButton>
              ) : null}
            </>
          ) : null}
        </div>
      ) : !error ? (
        <FixPlaceholder />
      ) : null}
      {latest && phase === "ended" ? (
        <div className="repair-result">
          <StatusBadge value={latest.result?.state || latest.state} />
          <a href={`#run/${latest.id}`}>View fix run</a>
          {canRetry && !readOnly ? (
            <Button
              disabled={busy}
              onClick={() =>
                void act(() =>
                  request(`/api/findings/${findingId}/repair`, "POST", {
                    retry: true,
                    ...(latest.repair.fork && {
                      publisher: "lux-qa",
                      action: "prepare",
                    }),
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
            ref={settingsButton}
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

async function findInstallation(request: RequestFn, repository: string) {
  const { installations } = await request<{
    installations: { installation_id: number; account_login: string }[];
  }>("/api/reviews");
  const account = repository.split("/")[0]?.toLowerCase();
  return installations.find(
    (item) => item.account_login.toLowerCase() === account,
  )?.installation_id;
}

// The link needs GitHub to confirm the pull request for this person. Until
// then, or if it can't, the message stands alone.
function ExpiredFix({
  repository,
  number,
  installationId,
  request,
}: {
  repository: string;
  number: number;
  installationId?: number;
  request: RequestFn;
}) {
  // Unset until GitHub has answered, since a closed one isn't waiting anymore.
  const [feed, setFeed] =
    useState<Partial<import("../src/reviews.ts").ReviewFeed>>();
  useEffect(() => {
    let live = true;
    void (async () => {
      const installation =
        installationId || (await findInstallation(request, repository));
      if (!installation) return {};
      return request<import("../src/reviews.ts").ReviewFeed>(
        "/api/reviews/search",
        "POST",
        { installationId: installation, repository, number },
      );
    })()
      .catch(() => ({}))
      .then((value) => {
        if (live) setFeed(value);
      });
    return () => {
      live = false;
    };
  }, [repository, number, installationId, request]);
  if (!feed) return null;
  if (feed.closed)
    return (
      <div className="review-fix-links">
        <PullReference
          id={feed.closed.id}
          state={feed.closed.merged ? "Merged" : "Closed"}
          url={`https://github.com/${repository}/pull/${number}`}
        />
      </div>
    );
  return (
    <LayerCard className="panel repair-panel finding-fix-panel">
      <ExpiredReview url={feed.expired?.url} />
    </LayerCard>
  );
}

function PublishedFix({
  repository,
  result,
  merged,
  installationId,
  request,
}: {
  repository: string;
  result: RepairResult;
  merged: boolean;
  installationId?: number;
  request: RequestFn;
}) {
  const [state, setState] = useState<PullState | undefined>(
    merged ? "Merged" : undefined,
  );
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState("");
  const [stale, setStale] = useState("");
  const id = String(result.number);
  useEffect(() => {
    if (merged) {
      setState("Merged");
      return;
    }
    let active = true,
      reading = false,
      loaded = false;
    const unavailable = (message: string) => {
      if (!active) return;
      loaded = false;
      setState(undefined);
      setStale("");
      setError(message);
    };
    const refresh = async () => {
      if (reading || document.visibilityState === "hidden") return;
      reading = true;
      try {
        const installation =
          installationId || (await findInstallation(request, repository));
        if (!installation)
          return unavailable("Connect GitHub to refresh this pull request.");
        const feed = await request<import("../src/reviews.ts").ReviewFeed>(
          "/api/reviews/search",
          "POST",
          { installationId: installation, repository, number: result.number },
        );
        if (!active) return;
        const pull = feed.bugs.find((item) => item.id === id);
        if (feed.closed?.id === id)
          setState(feed.closed.merged ? "Merged" : "Closed");
        else if (feed.stale?.id === id)
          setState(feed.stale.draft ? "Draft" : "Open");
        else if (pull?.publication) setState(pull.draft ? "Draft" : "Open");
        else
          return unavailable(
            "Review unavailable. Check the pull request on GitHub.",
          );
        loaded = true;
        setStale(feed.stale?.message || "");
        setError("");
      } catch (e) {
        const { status, message } = readFailure(
          e,
          "Check the pull request on GitHub.",
        );
        if (!loaded || !transientRead(status)) unavailable(message);
      } finally {
        reading = false;
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 60000);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [merged, id, installationId, repository, request, result.number, retry]);
  return (
    <div className="review-fix-links">
      {state ? (
        <PullReference id={id} state={state} url={result.url} />
      ) : (
        <a href={result.url} target="_blank" rel="noreferrer">
          #{id} · Open in GitHub
        </a>
      )}
      {stale && !merged && !error && <span role="status">{stale}</span>}
      {state &&
        state !== "Merged" &&
        state !== "Closed" &&
        !error &&
        !stale && (
          <LinkButton
            icon={<PullRequestIcon />}
            href={reviewPath(repository, id)}
          >
            Review fix
          </LinkButton>
        )}
      {error && (
        <>
          <span role="alert">{error}</span>
          <Button size="sm" onClick={() => setRetry((v) => v + 1)}>
            Retry status
          </Button>
        </>
      )}
    </div>
  );
}
