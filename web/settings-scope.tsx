import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { Agent, Project } from "../src/domain.ts";
import { projectRepository } from "../src/repository-address.ts";
import { navigate, type RequestFn, type State } from "./model.ts";
import { NativeSelect, SettingsList, SettingsRow } from "./ui.tsx";
import { ReadError, transientRead, useRead } from "./read-error.tsx";
import { canSwitchSettings } from "./use-unsaved-changes.ts";
import { bugAlertEvents, shownAlerts } from "../src/bug-alerts.ts";

export const scopedPages = [
  ["automatic-fixes", "Automatic fixes"],
  ["code-checks", "Code and checks"],
  ["review-merge", "Review and merge"],
  ["verification", "Verification"],
  ["triggers", "Triggers"],
  ["fix-preferences", "Fix preferences"],
  ["notifications", "Notifications"],
] as const;
export type ScopedPage = (typeof scopedPages)[number][0];
export const scoped = new Set<string>(scopedPages.map(([id]) => id));

export function scopeRoute(
  page: ScopedPage,
  projectId: string,
  agentId?: string,
) {
  return (
    "workspace/" +
    page +
    "?detail=" +
    encodeURIComponent([projectId, agentId].filter(Boolean).join(":"))
  );
}

// The dashboard state contains only the first page. Resolve a saved scope
// from later pages before offering edits, never substitute a different project.
function useChoices<T extends { id: string }>(
  kind: "project" | "agent",
  initial: T[],
  more: boolean,
  request: RequestFn,
  revision?: string,
) {
  const [extra, setExtra] = useState<T[]>([]);
  const [loaded, setLoaded] = useState(!more);
  const load = useCallback(
    async (signal: AbortSignal) => {
      let cursor: string | undefined;
      const items: T[] = [];
      do {
        const page: { items: T[]; nextCursor: string | null } = await request(
          "/api/history/search",
          "POST",
          { kind, pageSize: 100, cursor },
        );
        if (signal.aborted) return;
        items.push(...page.items);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      setExtra(items);
      setLoaded(true);
    },
    [kind, request, revision],
  );
  const error = useRead(more ? load : undefined);
  return {
    items: [
      ...new Map(
        [...extra, ...initial].map((item) => [item.id, item]),
      ).values(),
    ],
    error,
    loaded,
  };
}

export function SettingsScope({
  page,
  detail,
  state,
  request,
  render,
  edit,
  canConnect,
}: {
  page: ScopedPage;
  detail?: string;
  state: State;
  request: RequestFn;
  render: (project: Project, agent?: Agent) => ReactNode;
  edit?: (agent: Agent) => void;
  canConnect: boolean;
}) {
  const [projectId, agentId] = detail?.split(":") ?? [];
  const byAgent = ["triggers", "fix-preferences", "notifications"].includes(
    page,
  );
  const projects = useChoices(
    "project",
    state.projects,
    !!state.history?.project,
    request,
    state.revision,
  );
  const agents = useChoices(
    "agent",
    state.agents,
    byAgent && !!state.history?.agent,
    request,
    state.revision,
  );
  const error = projects.error ?? agents.error;
  const project = projectId
    ? projects.items.find((item) => item.id === projectId)
    : projects.items[0];
  const choices = agents.items.filter(
    (item) => item.projectId === project?.id && !item.archivedAt,
  );
  const agent = !byAgent
    ? undefined
    : agentId
      ? choices.find((item) => item.id === agentId)
      : choices[0];
  const loaded = projects.loaded && agents.loaded;
  const selected = agent?.id;
  useEffect(() => {
    if (!loaded || error || !project || (byAgent && agentId && !agent)) return;
    if (!projectId || (selected && !agentId))
      window.location.replace("#" + scopeRoute(page, project.id, selected));
  }, [loaded, error, project, agent, projectId, agentId, selected, page]);
  if (error && (!loaded || !transientRead(error.status)))
    return <ReadError {...error} />;
  if (!loaded) return <p role="status">Loading settings…</p>;
  const message = !project
    ? "Project unavailable."
    : !agent && byAgent
      ? "No active agent selected."
      : undefined;
  if (!projects.items.length)
    return (
      <p>
        No projects yet. <a href="#agents">Open Agents</a>
      </p>
    );
  return (
    <div className="scoped-settings">
      {error && <ReadError {...error} />}
      <div className="settings-scope-pickers">
        <NativeSelect
          aria-label="Project"
          value={project?.id ?? ""}
          onChange={(e) => {
            if (canSwitchSettings())
              navigate(scopeRoute(page, e.currentTarget.value));
          }}
        >
          {!project && (
            <option value="" disabled>
              Choose a project
            </option>
          )}
          {projects.items.map((item) => (
            <option value={item.id} key={item.id}>
              {projectRepository(item) || item.name}
            </option>
          ))}
        </NativeSelect>
        {byAgent && choices.length > 0 && (
          <NativeSelect
            aria-label="Agent"
            value={agent?.id ?? ""}
            onChange={(e) => {
              if (canSwitchSettings())
                navigate(scopeRoute(page, project!.id, e.currentTarget.value));
            }}
          >
            {!agent && (
              <option value="" disabled>
                Choose an agent
              </option>
            )}
            {choices.map((item) => (
              <option value={item.id} key={item.id}>
                {item.name}
              </option>
            ))}
          </NativeSelect>
        )}
      </div>
      {message || !project ? (
        <p>
          {message} <a href="#agents">Open Agents</a>
        </p>
      ) : page === "notifications" && agent ? (
        <>
          <p className="hint">
            These alerts go to the destinations connected to this workspace.
          </p>
          <SettingsList label="Agent notifications">
            {Object.entries({
              "finding.confirmed": "Bugs found",
              "run.failed": "Failed runs",
              "run.thread": "Run threads",
              "schedule.completed": "Schedule completion",
            }).map(([event, label]) => (
              <SettingsRow
                key={event}
                label={label}
                value={
                  shownAlerts(
                    agent.notificationEvents ?? bugAlertEvents,
                  ).includes(event)
                    ? "On"
                    : "Off"
                }
              />
            ))}
            {edit && (
              <SettingsRow
                label="Edit agent alerts"
                onClick={() => edit(agent)}
              />
            )}
          </SettingsList>
          {canConnect && (
            <SettingsList label="Workspace destinations">
              {["Email", "Slack", "Discord", "Webhook"].map((name) => (
                <SettingsRow
                  key={name}
                  label={name}
                  onClick={() =>
                    navigate(
                      "workspace/connections?detail=" + name.toLowerCase(),
                    )
                  }
                />
              ))}
            </SettingsList>
          )}
        </>
      ) : project.privateRepository &&
        !["verification", "triggers"].includes(page) ? (
        <p>Draft fixes are unavailable for private repositories.</p>
      ) : (
        <div key={project.id + ":" + agent?.id}>{render(project, agent)}</div>
      )}
    </div>
  );
}
