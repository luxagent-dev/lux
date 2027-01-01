"use client";

import { ConnectGithub, failedState } from "./github-connect.tsx";
import { useRead } from "./read-error.tsx";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Select } from "@cloudflare/kumo/components/select";
import type { Agent, Project } from "../src/domain.ts";
import { keptReads } from "./kept-reads.ts";
import { CONNECTION } from "./review-source.ts";
import type { RequestFn } from "./model.ts";
import { Disclosure } from "./ui.tsx";
import { workspaceApi } from "./workspace-api.ts";
import { leaveFor } from "./leave.ts";
import type { ReportSummary } from "./connection-summary.ts";

type Installation = { installation_id: number; account_login: string };
type Rule = {
  id: string;
  installation_id: number;
  repository_id: number;
  repository_name: string;
  environment: string;
  agent_id: string;
  enabled: boolean;
  max_runs_per_day: number;
  last_run_id: string | null;
  last_result: string | null;
};
type Settings = {
  configured: boolean;
  installations: Installation[];
  rules: Rule[];
};
type Repository = { id: number; full_name: string };

export function GitHubDeployments({
  request,
  agents,
  projects,
  notify,
  agentId,
  onSummary,
}: {
  request: RequestFn;
  agents: Agent[];
  projects: Project[];
  notify: (message: string) => void;
  agentId?: string;
  onSummary: ReportSummary;
}) {
  const [settings, setSettings] = useState<Settings>();
  const [installation, setInstallation] = useState("");
  const [repositories, setRepositories] = useState<Repository[]>();
  const [repository, setRepository] = useState("");
  const [agent, setAgent] = useState("");
  const [dailyLimit, setDailyLimit] = useState("1");
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    // Reviews shows the same connection, so it learns of a change made here.
    const saved = await keptReads(request).renew(CONNECTION, () =>
      request<Settings>("/api/deployments/github"),
    );
    const { rules, ...connection } = saved;
    // Pull request tests are set up on the Reviews page.
    const next = {
      ...connection,
      rules: rules.filter((rule) => rule.environment !== "preview"),
    };
    setSettings(next);
    setInstallation((current) =>
      next.installations.some(
        (item) => String(item.installation_id) === current,
      )
        ? current
        : String(next.installations[0]?.installation_id || ""),
    );
  }, [request]);
  const readError = useRead(refresh, "Could not load GitHub deployments.");
  const unavailable = !!readError;
  useEffect(() => {
    const on = settings?.rules.filter((rule) => rule.enabled).length ?? 0;
    onSummary(
      !settings
        ? unavailable
          ? { state: "unavailable" }
          : { state: "loading" }
        : !settings.configured
          ? { state: "off", detail: "Not available" }
          : settings.installations.length && !on
            ? {
                state: "connected",
                detail: settings.installations
                  .map((i) => i.account_login)
                  .join(", "),
              }
            : on
              ? {
                  state: "connected",
                  detail: on === 1 ? "1 repository" : `${on} repositories`,
                }
              : { state: "off", detail: "Not connected" },
    );
  }, [settings, unavailable, onSummary]);
  useEffect(() => {
    setAgent((current) =>
      agents.some((item) => item.id === current)
        ? current
        : agents.find((item) => item.id === agentId)?.id ||
          (agents.length === 1 ? agents[0]?.id || "" : ""),
    );
  }, [agentId, agents]);
  const readRepositories = useCallback(
    async (signal: AbortSignal) => {
      setRepositories(undefined);
      setRepository("");
      setPage(1);
      setHasMore(false);
      if (!installation) return;
      const result = await request<{
        repositories: Repository[];
        hasMore: boolean;
      }>(
        `/api/deployments/github/repositories?installationId=${installation}&page=1`,
      );
      if (signal.aborted) return;
      setRepositories(result.repositories);
      setRepository(String(result.repositories[0]?.id || ""));
      setHasMore(result.hasMore);
    },
    [installation, request],
  );
  const repositoryError = useRead(
    readRepositories,
    "Could not load repositories.",
  );
  const selectedAgent = agents.find((item) => item.id === agent);
  const selectedProject = projects.find(
    (item) => item.id === selectedAgent?.projectId,
  );
  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await action();
      await refresh();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not update deployment runs.",
      );
    } finally {
      setBusy(false);
    }
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    const selectedRepository = repositories?.find(
      (item) => String(item.id) === repository,
    );
    if (!selectedRepository) return;
    void act(async () => {
      await request("/api/deployments/github/rules", "POST", {
        installationId: Number(installation),
        repositoryId: selectedRepository.id,
        repositoryName: selectedRepository.full_name,
        agentId: agent,
        enabled: true,
        maxRunsPerDay: Number(dailyLimit),
      });
      notify("Production deployment runs enabled.");
    });
  };
  const connect = () =>
    leaveFor(
      workspaceApi(
        `/api/integrations/github/start${agentId ? `?agentId=${encodeURIComponent(agentId)}` : "?returnTo=connections"}`,
      ),
    );
  return (
    <section className="connection-panel-body deployment-settings">
      {(!settings ||
        readError ||
        (settings.configured && !settings.installations.length)) && (
        <ConnectGithub
          place="settings"
          canConnect
          state={readError ? "error" : settings ? "off" : "loading"}
          retry={readError?.retry}
          connect={connect}
        />
      )}
      {settings && !settings.configured ? (
        <p className="form-error">
          GitHub deployment connection is not configured for Lux.
        </p>
      ) : null}
      {settings?.configured ? (
        <>
          {settings.installations.length ? (
            <div className="connect-accounts">
              {settings.installations.map((item) => (
                <div key={item.installation_id}>
                  <strong>{item.account_login}</strong>
                  <Button variant="secondary" onClick={connect}>
                    Change access
                  </Button>
                  <Disclosure label="Disconnect">
                    <p className="hint">
                      Disconnecting this account removes its deployment rules
                      from Lux. You can also remove the Lux app in GitHub.
                    </p>
                    <Button
                      variant="secondary-destructive"
                      disabled={busy}
                      onClick={() =>
                        void act(async () => {
                          await request(
                            `/api/deployments/github/installations/${item.installation_id}`,
                            "DELETE",
                          );
                        })
                      }
                    >
                      Disconnect {item.account_login}
                    </Button>
                  </Disclosure>
                </div>
              ))}
            </div>
          ) : null}
          {settings.installations.length > 0 && (
            <div className="deployment-heading">
              <p>
                Start a saved agent after a successful production deployment on
                GitHub.
              </p>
              <p className="hint">
                Your host must report deployment status to GitHub.
              </p>
            </div>
          )}
          {settings.installations.length ? (
            <form onSubmit={save} className="deployment-form">
              {settings.installations.length > 1 ? (
                <Select
                  label="GitHub account"
                  value={installation}
                  onValueChange={(value) => setInstallation(value || "")}
                  items={Object.fromEntries(
                    settings.installations.map((item) => [
                      String(item.installation_id),
                      item.account_login,
                    ]),
                  )}
                />
              ) : null}
              {repositories?.length === 1 && !hasMore ? (
                <p>Repository: {repositories[0]?.full_name}</p>
              ) : repositories?.length ? (
                <Select
                  label="Repository"
                  value={repository}
                  onValueChange={(value) => setRepository(value || "")}
                  items={Object.fromEntries(
                    repositories.map((item) => [
                      String(item.id),
                      item.full_name,
                    ]),
                  )}
                />
              ) : null}
              {repositories?.length === 0 && !hasMore && !repositoryError && (
                <ConnectGithub
                  place="settings"
                  state="empty"
                  account={
                    settings.installations.find(
                      (i) => String(i.installation_id) === installation,
                    )?.account_login
                  }
                  canConnect
                  connect={connect}
                />
              )}
              {hasMore ? (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      const next = await request<{
                        repositories: Repository[];
                        hasMore: boolean;
                      }>(
                        `/api/deployments/github/repositories?installationId=${installation}&page=${page + 1}`,
                      );
                      setRepositories((current) => [
                        ...(current ?? []),
                        ...next.repositories,
                      ]);
                      setPage(page + 1);
                      setHasMore(next.hasMore);
                    })
                  }
                >
                  Show more repositories
                </Button>
              ) : null}
              {agents.length === 1 ? (
                <p>Agent: {agents[0]?.name}</p>
              ) : (
                <Select
                  label="Agent"
                  placeholder="Choose an agent"
                  value={agent}
                  onValueChange={(value) => setAgent(value || "")}
                  items={Object.fromEntries(
                    agents.map((item) => [item.id, item.name]),
                  )}
                />
              )}
              <Select
                label="Maximum runs per 24 hours"
                value={dailyLimit}
                onValueChange={(value) => setDailyLimit(value || "1")}
                items={{
                  "1": "1 run",
                  "3": "3 runs",
                  "5": "5 runs",
                  "10": "10 runs",
                  "20": "20 runs",
                }}
              />
              {selectedAgent ? (
                <p className="hint">
                  {selectedProject?.origin || "Project unavailable"} · Up to{" "}
                  {selectedAgent.maxMinutes} minutes per run ·{" "}
                  {selectedAgent.maxCostCents
                    ? `$${(selectedAgent.maxCostCents / 100).toFixed(2)} projected cost limit`
                    : "Set an agent cost limit before you enable this rule"}
                  .
                </p>
              ) : null}
              <Button
                type="submit"
                disabled={
                  busy || !repository || !agent || !selectedAgent?.maxCostCents
                }
              >
                Enable production runs
              </Button>
            </form>
          ) : null}
          {settings.rules.map((rule) => (
            <div key={rule.id} className="deployment-rule">
              <div>
                <strong>{rule.repository_name}</strong>
                <p>
                  {agents.find((item) => item.id === rule.agent_id)?.name ||
                    "Agent removed"}{" "}
                  · {rule.enabled ? "On" : "Off"} · Up to{" "}
                  {rule.max_runs_per_day} runs per 24 hours
                </p>
                {rule.last_result ? (
                  <p>
                    {rule.last_result}
                    {rule.last_run_id ? (
                      <>
                        {" "}
                        <a href={`#run/${rule.last_run_id}`}>Open run</a>
                      </>
                    ) : null}
                  </p>
                ) : null}
              </div>
              <div className="chat-actions">
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await request(
                        `/api/deployments/github/rules/${rule.id}`,
                        "PUT",
                        { enabled: !rule.enabled },
                      );
                    })
                  }
                >
                  {rule.enabled ? "Turn off" : "Turn on"}
                </Button>
                <Button
                  variant="secondary-destructive"
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await request(
                        `/api/deployments/github/rules/${rule.id}`,
                        "DELETE",
                      );
                    })
                  }
                >
                  Remove
                </Button>
              </div>
            </div>
          ))}
        </>
      ) : null}
      {repositoryError && (
        <ConnectGithub
          place="settings"
          state={failedState(repositoryError.message)}
          account={
            settings?.installations.find(
              (i) => String(i.installation_id) === installation,
            )?.account_login
          }
          canConnect
          connect={connect}
          retry={repositoryError.retry}
        />
      )}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
