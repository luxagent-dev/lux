import { findingHref } from "./finding-address.ts";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import type {
  PreviewBug,
  PreviewCheckDetail,
  PreviewCheckView,
} from "../src/preview-checks.ts";
import { CheckStage } from "./check-stage.tsx";
import { CheckTests } from "./check-tests.tsx";
import { LinearFindingAction } from "./linear.tsx";
import {
  copyFindingReport,
  FindingText,
  ReproductionSteps,
} from "./finding-links.tsx";
import {
  ArrowLeftIcon,
  BugIcon,
  CheckIcon,
  CopyIcon,
  GlobeIcon,
  LoadingIcon,
  MinusIcon,
  PullRequestIcon,
} from "./icons.tsx";
import { keptReads, useKept } from "./kept-reads.ts";
import { dollars, type RequestFn } from "./model.ts";
import { Waiting } from "./loading.tsx";
import { ControlTooltip, Disclosure, EmptyState, SpendMeter } from "./ui.tsx";

const UNFINISHED = ["waiting", "running", "reporting"];
export const unfinished = (check: Pick<PreviewCheckView, "state">) =>
  UNFINISHED.includes(check.state);
const commit = (sha: string) => sha.slice(0, 7);
const bugCount = (n: number) => `${n} ${n === 1 ? "bug" : "bugs"}`;

// Reads now, then again while active and someone can see the page.
export function usePolled<T>(
  request: RequestFn,
  key: string,
  load: () => Promise<T>,
  wait: (value: T) => number | undefined,
) {
  const reads = keptReads(request);
  const value = useKept<T>(request, key);
  const [error, setError] = useState("");
  const read = useCallback(async () => {
    try {
      await reads.read(key, load);
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Cannot reach Lux.");
    }
  }, [reads, key, load]);
  useEffect(() => {
    void read();
  }, [read]);
  const delay = value === undefined ? undefined : wait(value);
  useEffect(() => {
    if (!delay) return;
    let busy = false;
    const poll = () => {
      if (busy || document.visibilityState !== "visible") return;
      busy = true;
      void read().finally(() => (busy = false));
    };
    const timer = setInterval(poll, delay);
    document.addEventListener("visibilitychange", poll);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [delay, read]);
  return { value, error, read };
}

// What a check found, in a few words, with its icon.
export function checkSummary(check: PreviewCheckView): {
  tone: "active" | "bug" | "fixed" | "quiet";
  icon: ReactNode;
  text: string;
} {
  const { result } = check;
  if (check.state === "waiting")
    return { tone: "quiet", icon: <MinusIcon />, text: "Waiting to start" };
  if (check.state === "running" || check.state === "reporting")
    return { tone: "active", icon: <LoadingIcon />, text: "Testing" };
  if (check.state === "superseded")
    return {
      tone: "quiet",
      icon: <MinusIcon />,
      text: "Replaced by newer commit",
    };
  if (!result)
    return {
      tone: "quiet",
      icon: <MinusIcon />,
      text: check.reason || "Not tested",
    };
  const open =
    result.bugs +
    result.earlier.filter((item) => item.status === "still_failing").length;
  const fixed = result.earlier.filter((item) => item.status === "fixed").length;
  if (open)
    return {
      tone: "bug",
      icon: <BugIcon />,
      text: `${bugCount(open)}${fixed ? `, ${fixed} fixed` : ""}${result.finished ? "" : ", did not finish"}`,
    };
  if (!result.finished)
    return { tone: "quiet", icon: <MinusIcon />, text: "Did not finish" };
  return {
    tone: "fixed",
    icon: <CheckIcon />,
    text: fixed ? `${bugCount(fixed)} fixed` : "No bugs found",
  };
}

// Open bugs first, so the page opens on what still needs work.
const ORDER: Record<PreviewBug["state"], number> = {
  open: 0,
  checking: 1,
  not_checked: 2,
  fixed: 3,
};
const BUG_STATE: Record<PreviewBug["state"], string> = {
  open: "Open",
  checking: "Checking again",
  not_checked: "Not checked again",
  fixed: "Fixed",
};

export function CheckPage({
  id,
  request,
  notify,
  canEdit,
}: {
  id: string;
  request: RequestFn;
  notify: (message: string) => void;
  canEdit: boolean;
}) {
  const load = useCallback(
    () =>
      request<PreviewCheckDetail>(
        `/api/deployments/github/preview-checks/${id}`,
      ),
    [id, request],
  );
  const {
    value: check,
    error,
    read,
  } = usePolled(request, `test:${id}`, load, (next) =>
    next.state === "waiting" ? 15000 : unfinished(next) ? 5000 : undefined,
  );
  const [chosen, setChosen] = useState<string>();
  if (!check)
    return error ? (
      <div className="check-unavailable">
        <EmptyState
          title="Test unavailable"
          action={
            <Button variant="secondary" onClick={() => void read()}>
              Try again
            </Button>
          }
        >
          {error}
        </EmptyState>
      </div>
    ) : (
      <Waiting retry={() => void read()}>
        <CheckPlaceholder />
      </Waiting>
    );
  const bugs = [...check.bugs].sort((a, b) => ORDER[a.state] - ORDER[b.state]);
  const working = unfinished(check);
  const bug =
    bugs.find((item) => item.id === chosen) ??
    // While a test runs, follow it rather than an earlier commit's bug.
    (working ? bugs.find((item) => item.state === "open") : bugs[0]);
  const pictures = bug ? bug.pictures : check.latest;
  return (
    <article className="check-page-body">
      <CheckHeader check={check} />
      <div
        className="check-layout"
        data-pictures={pictures.length > 0 || undefined}
      >
        {pictures.length ? (
          <CheckStage
            key={bug?.id ?? "latest"}
            pictures={pictures}
            fixed={bug?.fixed?.picture}
            bug={!!bug}
            live={working && !bug}
          />
        ) : null}
        <div className="check-panel">
          <div className="check-lead">
            {bug ? (
              <BugReport
                key={bug.id}
                bug={bug}
                request={request}
                notify={notify}
                canEdit={canEdit}
              />
            ) : (
              <Outcome check={check} />
            )}
            {check.result && !check.result.finished && bug ? (
              <p className="check-stopped">
                Lux did not finish testing. {check.result.stopped}
              </p>
            ) : null}
          </div>
          <div className="check-rest">
            {bugs.length > 1 || (working && bugs.length) ? (
              <section className="check-bugs">
                <h3>Bugs</h3>
                <ul>
                  {bugs.map((item) => (
                    <li key={item.id}>
                      {/* design-system: native button: each row stacks a bug title over its state. */}
                      <button
                        type="button"
                        aria-pressed={item.id === bug?.id}
                        onClick={() => {
                          setChosen(item.id);
                          // On a phone the list sits below the report it changes.
                          window.scrollTo({ top: 0 });
                        }}
                      >
                        <span>{item.title}</span>
                        <span>{BUG_STATE[item.state]}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            <CheckTests {...check.tests} />
            {check.commits.length > 1 ? (
              <section className="check-commits">
                <h3>Commits</h3>
                <ul>
                  {check.commits.map((item) => (
                    <li key={item.id}>
                      <a
                        href={`#check/${item.id}`}
                        aria-current={item.id === check.id ? "page" : undefined}
                      >
                        <code>{commit(item.sha)}</code>
                        <span>{checkSummary(item).text}</span>
                      </a>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            {check.cost && check.cost.limitMicros ? (
              <SpendMeter
                label="Cost"
                value={
                  check.cost.known
                    ? `${dollars(check.cost.spentMicros)} of ${dollars(check.cost.limitMicros)}`
                    : `At least ${dollars(check.cost.spentMicros)} of ${dollars(check.cost.limitMicros)}`
                }
                spent={check.cost.spentMicros}
                limit={check.cost.limitMicros}
              />
            ) : null}
          </div>
        </div>
      </div>
    </article>
  );
}

function CheckHeader({ check }: { check: PreviewCheckDetail }) {
  const { pullRequest } = check;
  const name = pullRequest?.title || `Commit ${commit(check.sha)}`;
  return (
    <header className="check-header">
      <ControlTooltip label="Back" portal placement="below">
        <LinkButton
          variant="ghost"
          shape="square"
          icon={<ArrowLeftIcon />}
          aria-label="Back to pull request tests"
          href="#checks"
        />
      </ControlTooltip>
      <p>
        <strong title={name}>{name}</strong>
        <span>
          {check.repository}
          {pullRequest ? ` #${pullRequest.number}` : ""}
        </span>
      </p>
      {check.previewUrl ? (
        <LinkButton
          variant="secondary"
          icon={<GlobeIcon />}
          aria-label="Open preview"
          href={check.previewUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          <span>Preview</span>
        </LinkButton>
      ) : null}
      {pullRequest ? (
        <LinkButton
          variant="secondary"
          icon={<PullRequestIcon />}
          aria-label="Open pull request"
          href={check.commentUrl ?? pullRequest.url}
          target="_blank"
          rel="noopener noreferrer"
        >
          <span>Pull request</span>
        </LinkButton>
      ) : null}
    </header>
  );
}

function BugReport({
  bug,
  request,
  notify,
  canEdit,
}: {
  bug: PreviewBug;
  request: RequestFn;
  notify: (message: string) => void;
  canEdit: boolean;
}) {
  const steps = <ReproductionSteps text={bug.steps} />;
  return (
    <>
      <h1>{bug.title}</h1>
      {bug.fixed ? (
        <p className="check-fixed">
          <CheckIcon /> Fixed in <code>{commit(bug.fixed.sha)}</code>
        </p>
      ) : null}
      <dl className="check-facts">
        <div>
          <dt>{bug.fixed ? "Showed" : "Shows"}</dt>
          <dd>
            <FindingText text={bug.actual} />
          </dd>
        </div>
        <div>
          <dt>Expected</dt>
          <dd>
            <FindingText text={bug.expected} />
          </dd>
        </div>
      </dl>
      <div className="check-actions">
        {canEdit && !bug.fixed ? (
          <LinearFindingAction
            finding={bug}
            request={request}
            onResumeHandled={() => undefined}
          />
        ) : null}
        <Button
          variant="secondary"
          icon={<CopyIcon />}
          onClick={() => void copyFindingReport(bug, notify)}
        >
          Copy report
        </Button>
        <LinkButton
          variant="ghost"
          className="check-open"
          href={findingHref(bug.id)}
        >
          Open finding
        </LinkButton>
      </div>
      {bug.pictures.length ? (
        <Disclosure label="Steps">{steps}</Disclosure>
      ) : (
        <section>
          <h3>Steps</h3>
          {steps}
        </section>
      )}
    </>
  );
}

// The page's lead when there is no bug to show.
function Outcome({ check }: { check: PreviewCheckDetail }) {
  const [title, detail] =
    check.state === "waiting"
      ? ["Waiting to start", undefined]
      : unfinished(check)
        ? ["Testing this pull request", undefined]
        : check.state === "superseded"
          ? ["Replaced by a newer commit", undefined]
          : !check.result
            ? ["Not tested", check.reason]
            : check.result.finished
              ? ["No bugs found", undefined]
              : ["Lux did not finish testing", check.result.stopped];
  return (
    <>
      <h1>{title}</h1>
      <p>
        {detail ? (
          detail
        ) : (
          <>
            Commit <code>{commit(check.sha)}</code>
          </>
        )}
      </p>
    </>
  );
}

// Holds the page's shape while it loads.
export function CheckPlaceholder() {
  return (
    <div className="check-page-body" aria-hidden="true">
      <div className="check-header" />
      <div className="check-layout" data-pictures>
        <div className="check-stage">
          <div className="check-frame" style={{ aspectRatio: 1.6 }} />
        </div>
        <div className="check-panel" />
      </div>
    </div>
  );
}
