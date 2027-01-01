import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Select } from "@cloudflare/kumo/components/select";
import { DialogFrame } from "./dialog/dialog.tsx";
import {
  ArchiveIcon,
  CheckIcon,
  FilterIcon,
  LoadingIcon,
  PauseIcon,
  WarningIcon,
} from "./icons.tsx";
import type { AgentSort, AgentStatus } from "../src/agent-order.ts";
import { plannedScheduleStop } from "../src/agent-status.ts";
import { scheduleEnabled } from "../src/schedule-limits.ts";
import type { Agent } from "../src/domain.ts";
import type { RequestFn, RunSummary } from "./model.ts";

export type AgentListOrder = AgentSort | "status";

export function AgentOrganizationControls({
  view,
  sort,
  setView,
  setSort,
}: {
  view: AgentStatus;
  sort: AgentListOrder;
  setView: (value: AgentStatus) => void;
  setSort: (value: AgentListOrder) => void;
}) {
  const [draft, setDraft] = useState<{
    view: AgentStatus;
    sort: AgentListOrder;
  }>();
  const count = Number(view !== "active") + Number(sort !== "custom");
  const close = () => setDraft(undefined);
  const apply = (next: NonNullable<typeof draft>) => {
    setView(next.view);
    setSort(next.sort);
    close();
  };
  return (
    <>
      <Button
        variant="secondary"
        className="run-filter"
        icon={<FilterIcon />}
        onClick={() => setDraft({ view, sort })}
      >
        Filter{count ? ` (${count})` : ""}
      </Button>
      {draft ? (
        <Dialog.Root
          open
          onOpenChange={(open) => {
            if (!open) close();
          }}
        >
          <DialogFrame
            id="agent-filters"
            title="Filter agents"
            onClose={close}
            footer={
              <>
                <Button
                  variant="secondary"
                  onClick={() => apply({ view: "active", sort: "custom" })}
                >
                  Clear filters
                </Button>
                <Button onClick={() => apply(draft)}>Apply</Button>
              </>
            }
          >
            <div className="finding-inbox-fields">
              <Select
                label="Agent view"
                items={{
                  active: "Not archived",
                  archived: "Archived",
                  all: "All agents",
                }}
                value={draft.view}
                onValueChange={(value) =>
                  setDraft({ ...draft, view: value || "active" })
                }
              />
              <Select
                label="Sort agents"
                items={{
                  status: "By status",
                  custom: "Custom order",
                  newest: "Newest first",
                  oldest: "Oldest first",
                  name: "Name",
                }}
                value={draft.sort}
                onValueChange={(value) =>
                  setDraft({ ...draft, sort: value || "custom" })
                }
              />
            </div>
          </DialogFrame>
        </Dialog.Root>
      ) : null}
    </>
  );
}

export function AgentColumns() {
  return (
    <div className="agent-columns">
      <span>Agent</span>
      <span>Repository</span>
      <span>Status</span>
      <span>Trigger</span>
      <span>Last run</span>
      <span>Next run</span>
    </div>
  );
}

export function AgentState({
  agent,
  run,
  lost,
}: {
  agent: Agent;
  run?: Pick<RunSummary, "state">;
  lost?: boolean;
}) {
  const blocked =
    lost ||
    agent.queuedStartError ||
    (agent.scheduleDisabledReason &&
      !plannedScheduleStop(agent.scheduleDisabledReason));
  const [Icon, label] = agent.archivedAt
    ? ([ArchiveIcon, "Archived"] as const)
    : run?.state === "paused"
      ? ([PauseIcon, "Paused"] as const)
      : run?.state === "blocked" || blocked
        ? ([WarningIcon, "Blocked"] as const)
        : agent.queuedStart || run?.state === "queued"
          ? ([LoadingIcon, "Queued"] as const)
          : run &&
              [
                "running",
                "verifying",
                "pausing",
                "stopping",
                "cleaning",
              ].includes(run.state)
            ? ([
                LoadingIcon,
                run.state === "running"
                  ? "Running"
                  : run.state[0]!.toUpperCase() + run.state.slice(1),
              ] as const)
            : ([CheckIcon, "Active"] as const);
  return (
    <span className="agent-state" data-state={label}>
      <Icon />
      {label}
    </span>
  );
}

export function nextAgentRun(agent: Agent, deployed?: boolean) {
  if (deployed && !agent.archivedAt && !agent.nextRunAt) return "On deployment";
  if (!scheduleEnabled(agent) || !agent.nextRunAt) return "—";
  const next = new Date(agent.nextRunAt);
  return next.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

// Deployment rules are workspace-wide. Read once per view, never per row.
export function useAgentDeployments(
  request: RequestFn,
  hosted: boolean,
  revision?: string,
) {
  const [rules, setRules] = useState<Map<string, string>>();
  useEffect(() => {
    if (!hosted) return;
    let current = true;
    request<{
      rules: { enabled: boolean; agent_id: string; repository_name: string }[];
    }>("/api/deployments/github")
      .then(({ rules }) => {
        if (current)
          setRules(
            new Map(
              rules
                .filter((rule) => rule.enabled)
                .map((rule) => [rule.agent_id, rule.repository_name]),
            ),
          );
      })
      .catch(() => {
        if (current) setRules(undefined);
      });
    return () => {
      current = false;
    };
  }, [request, hosted, revision]);
  return rules;
}
