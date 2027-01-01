import { useRead } from "./read-error.tsx";
import { workspaceApi } from "./workspace-api.ts";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Select } from "@cloudflare/kumo/components/select";
import type { Agent } from "../src/domain.ts";
import type { PreviewCheckView } from "../src/preview-checks.ts";
import { checkSummary, unfinished, usePolled } from "./check-page.tsx";
import { ConnectGithub, failedState } from "./github-connect.tsx";
import { leaveFor } from "./leave.ts";
import { navigate, relativeDate, type RequestFn } from "./model.ts";
import { PlaceholderRows, Waiting } from "./loading.tsx";
import {
  EmptyState,
  FilterTabs,
  focusAfterKey,
  SettingsSwitch,
  Stepper,
} from "./ui.tsx";

type Rule = {
  id: string;
  installation_id: number;
  repository_id: number;
  repository_name: string;
  environment: string;
  agent_id: string;
  enabled: boolean;
  max_runs_per_day: number;
};
type Settings = {
  configured: boolean;
  installations: { installation_id: number; account_login: string }[];
  rules: Rule[];
};
type Repository = { id: number; full_name: string; installationId: number };

const DEFAULT_DAILY_LIMIT = 3;
const FIRST_REPOSITORIES = 5;
const SAVE_AFTER_MS = 500;
const failure = (cause: unknown) =>
  cause instanceof Error ? cause.message : "Cannot reach Lux.";

// The two halves of Reviews: tests of pull requests, and Lux's own fixes.
export function ReviewHeading({
  current,
  tests,
  fixes,
  request,
}: {
  current: "tests" | "fixes";
  tests?: number;
  fixes?: string;
  request?: RequestFn;
}) {
  const [testCount, setTestCount] = useState<number>();
  useEffect(() => {
    if (!request) return;
    let current = true;
    void request<{ checks: PreviewCheckView[] }>(
      "/api/deployments/github/preview-checks?limit=50",
    )
      .then(({ checks }) => {
        if (current) setTestCount(latestPerPull(checks).length);
      })
      .catch(() => {
        if (current) setTestCount(undefined);
      });
    return () => {
      current = false;
    };
  }, [request]);
  const count = (value: number | string | undefined) =>
    value === undefined ? null : <span aria-hidden="true" data-count={value} />;

  const heading = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (document.activeElement === document.body)
      focusAfterKey(
        heading.current?.querySelector<HTMLButtonElement>(
          'button[aria-pressed="true"]',
        ),
      );
  }, [current]);
  return (
    <div ref={heading} className="review-source-heading">
      <h1>Reviews</h1>
      <FilterTabs
        label="Reviews"
        value={current}
        options={[
          ["tests", <>Tests{count(tests ?? testCount)}</>],
          ["fixes", <>Fixes{count(fixes)}</>],
        ]}
        onChange={(next) => {
          if (next !== current)
            navigate(next === "tests" ? "checks" : "reviews");
        }}
      />
    </div>
  );
}

export function CheckList({
  restartNotice,
  agents,
  request,
  canConnect,
  canEdit,
}: {
  restartNotice?: ReactNode;
  agents: Agent[];
  request: RequestFn;
  canConnect: boolean;
  canEdit: boolean;
}) {
  const load = useCallback(
    async () =>
      (
        await request<{ checks: PreviewCheckView[] }>(
          "/api/deployments/github/preview-checks?limit=50",
        )
      ).checks,
    [request],
  );
  const { value, error, read } = usePolled(load, (checks) =>
    checks.some(unfinished) ? 15000 : undefined,
  );
  const pulls = value && latestPerPull(value);
  return (
    <section className="checks" aria-label="Pull request tests">
      <header className="checks-heading">
        <ReviewHeading current="tests" tests={pulls?.length} />
      </header>
      <CheckSetup
        restartNotice={restartNotice}
        canConnect={canConnect}
        agents={agents}
        request={request}
        canEdit={canEdit}
      />
      {pulls ? (
        pulls.length ? (
          <section className="checks-pulls">
            <h2>Pull requests</h2>
            <ul>
              {pulls.map((check) => (
                <PullRow key={check.id} check={check} />
              ))}
            </ul>
          </section>
        ) : null
      ) : error ? (
        <EmptyState
          title="Could not load pull requests"
          action={
            <Button variant="secondary" onClick={() => void read()}>
              Try again
            </Button>
          }
        >
          {error}
        </EmptyState>
      ) : (
        <Waiting retry={() => void read()}>
          <PlaceholderRows label="Loading pull requests" />
        </Waiting>
      )}
    </section>
  );
}

// One row per pull request: its newest commit. The host can deploy a commit
// twice, so a skipped copy gives way to the check that ran.
function latestPerPull(checks: PreviewCheckView[]) {
  const rows = new Map<string, PreviewCheckView>();
  for (const check of checks) {
    if (!check.pullRequest) continue;
    const key = `${check.repository}#${check.pullRequest.number}`;
    const shown = rows.get(key);
    if (
      !shown ||
      (shown.state === "skipped" && check.sha === shown.sha && check.runId)
    )
      rows.set(key, check);
  }
  return [...rows.values()];
}

function PullRow({ check }: { check: PreviewCheckView }) {
  const { tone, icon, text } = checkSummary(check);
  const { number, title } = check.pullRequest!;
  return (
    <li>
      <a href={`#check/${check.id}`} data-tone={tone}>
        <span className="checks-icon">{icon}</span>
        <span className="checks-title">
          <strong>{title}</strong>
          <span>
            {check.repository} #{number}
          </span>
        </span>
        <span className="checks-result">{text}</span>
        <time dateTime={check.createdAt}>{relativeDate(check.createdAt)}</time>
      </a>
    </li>
  );
}

function CheckSetup({
  restartNotice,
  agents,
  request,
  canConnect,
  canEdit,
}: {
  agents: Agent[];
  request: RequestFn;
  canConnect: boolean;
  canEdit: boolean;
  restartNotice?: ReactNode;
}) {
  const [settings, setSettings] = useState<Settings>();
  const [repositories, setRepositories] = useState<Repository[]>([]);
  // The next page to read for each GitHub account that has more.
  const [pages, setPages] = useState<Record<number, number>>({});
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const read = useCallback(async () => {
    const next = await request<Settings>("/api/deployments/github");
    setSettings(next);
    return next;
  }, [request]);
  const readRepositories = useCallback(
    async (wanted: Record<number, number>) => {
      const found = await Promise.all(
        Object.entries(wanted).map(async ([installationId, page]) => ({
          installationId: Number(installationId),
          page,
          ...(await request<{
            repositories: { id: number; full_name: string }[];
            hasMore: boolean;
          }>(
            `/api/deployments/github/repositories?installationId=${installationId}&page=${page}`,
          )),
        })),
      );
      setRepositories((known) => {
        const ids = new Set(known.map((item) => item.id));
        return [
          ...known,
          ...found.flatMap(({ installationId, repositories }) =>
            repositories
              .filter((item) => !ids.has(item.id))
              .map((item) => ({ ...item, installationId })),
          ),
        ];
      });
      setPages(
        Object.fromEntries(
          found
            .filter((item) => item.hasMore)
            .map((item) => [item.installationId, item.page + 1]),
        ),
      );
    },
    [request],
  );
  const [loaded, setLoaded] = useState(false);
  const start = useCallback(async () => {
    const { installations } = await read();
    await readRepositories(
      Object.fromEntries(
        installations.map((item) => [item.installation_id, 1]),
      ),
    );
    setLoaded(true);
  }, [read, readRepositories]);
  const loadError = useRead(start);
  if (settings && !settings.configured) return null;
  if (
    loadError ||
    !settings ||
    !loaded ||
    !settings.installations.length ||
    (!repositories.length &&
      !Object.keys(pages).length &&
      !settings.rules.some((rule) => rule.environment === "preview"))
  )
    return (
      <ConnectGithub
        place="tests"
        failed={!!restartNotice}
        state={
          loadError
            ? failedState(loadError.message)
            : !settings || !loaded
              ? "loading"
              : settings.installations.length
                ? "empty"
                : "off"
        }
        account={settings?.installations.map((i) => i.account_login).join(", ")}
        retry={loadError?.retry}
        canConnect={canConnect}
        connect={() =>
          leaveFor(
            workspaceApi("/api/integrations/github/start?returnTo=checks"),
          )
        }
      />
    );
  // Only an agent with a cost limit may start on its own.
  const eligible = agents.filter((agent) => agent.maxCostCents);
  const rules = settings.rules.filter((rule) => rule.environment === "preview");
  const others = repositories.filter(
    (item) => !rules.some((rule) => Number(rule.repository_id) === item.id),
  );
  const shown = all ? others : others.slice(0, FIRST_REPOSITORIES);
  const save = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(failure(cause));
    } finally {
      // Show what is saved, also after a refused change.
      await read().catch(() => undefined);
      setBusy(false);
    }
  };
  const put = (
    repository: Repository,
    agentId: string,
    maxRunsPerDay: number,
    enabled = true,
  ) =>
    save(() =>
      request("/api/deployments/github/rules", "POST", {
        installationId: repository.installationId,
        repositoryId: repository.id,
        repositoryName: repository.full_name,
        agentId,
        environment: "preview",
        enabled,
        maxRunsPerDay,
      }),
    );
  return (
    <section className="checks-setup">
      {restartNotice}
      <h2>Test pull requests</h2>

      {error ? (
        <p className="error-text" role="alert">
          {error}
        </p>
      ) : null}
      {!eligible.length ? (
        <p>
          {agents.length
            ? "Set a cost limit on an agent first."
            : "Create an agent first."}{" "}
          <a className="pull-request-link" href="#agents">
            Open Agents
          </a>
        </p>
      ) : null}
      <ul>
        {rules.map((rule) => (
          <RuleRow
            key={rule.id}
            rule={rule}
            agents={eligible}
            disabled={!canEdit || busy}
            toggle={(enabled) =>
              save(() =>
                request(`/api/deployments/github/rules/${rule.id}`, "PUT", {
                  enabled,
                }),
              )
            }
            change={(agentId, limit) =>
              put(
                {
                  id: Number(rule.repository_id),
                  full_name: rule.repository_name,
                  installationId: Number(rule.installation_id),
                },
                agentId,
                limit,
              )
            }
          />
        ))}
        {shown.map((repository) => (
          <li key={repository.id}>
            <SettingsSwitch
              label={repository.full_name}
              checked={false}
              disabled={!canEdit || busy || !eligible.length}
              onCheckedChange={() =>
                void put(repository, eligible[0]!.id, DEFAULT_DAILY_LIMIT)
              }
            />
          </li>
        ))}
      </ul>
      {shown.length < others.length || (all && Object.keys(pages).length) ? (
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() => {
            if (!all) return setAll(true);
            void save(() => readRepositories(pages));
          }}
        >
          More repositories
        </Button>
      ) : null}
    </section>
  );
}

function RuleRow({
  rule,
  agents,
  disabled,
  toggle,
  change,
}: {
  rule: Rule;
  agents: Agent[];
  disabled: boolean;
  toggle: (enabled: boolean) => void;
  change: (agentId: string, limit: number) => void;
}) {
  const [limit, setLimit] = useState(rule.max_runs_per_day);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => setLimit(rule.max_runs_per_day), [rule.max_runs_per_day]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const agent = agents.find((item) => item.id === rule.agent_id);
  const daily = agent && (limit * (agent.maxCostCents ?? 0)) / 100;
  return (
    <li>
      <SettingsSwitch
        label={rule.repository_name}
        checked={rule.enabled}
        disabled={disabled}
        onCheckedChange={toggle}
      />
      {rule.enabled ? (
        <div className="checks-limit">
          <Select
            aria-label={`Agent for ${rule.repository_name}`}
            value={agent ? agent.id : ""}
            disabled={disabled}
            items={{
              ...(agent ? {} : { "": "Choose an agent" }),
              ...Object.fromEntries(agents.map((item) => [item.id, item.name])),
            }}
            onValueChange={(value) => {
              if (value && value !== rule.agent_id)
                change(String(value), limit);
            }}
          />
          <Stepper
            label="Tests a day"
            value={limit}
            min={1}
            max={20}
            step={1}
            format={(value) => `${value} a day`}
            disabled={disabled || !agent}
            onChange={(value) => {
              setLimit(value);
              // One save after the last press.
              clearTimeout(timer.current);
              timer.current = setTimeout(
                () => change(rule.agent_id, value),
                SAVE_AFTER_MS,
              );
            }}
          />
          {daily ? <p>Up to about ${daily.toFixed(2)} a day</p> : null}
        </div>
      ) : null}
    </li>
  );
}
