import { createHash } from "node:crypto";
import type { Agent, Project } from "./domain.ts";
import type { ChatAgent } from "./chat-run.ts";

export function chatAgentRevision(agent: Agent, project: Project) {
  const settings = { ...agent } as Record<string, unknown>;
  for (const key of [
    "createdAt",
    "updatedAt",
    "lastRunAt",
    "nextRunAt",
    "scheduleDisabledReason",
    "scheduledMonth",
    "scheduledRuns",
    "scheduledRunsTotal",
    "scheduledReservedMinutes",
    "scheduledCostCapacityCents",
    "skippedScheduledRuns",
    "lastScheduleSkipReason",
  ])
    delete settings[key];
  const target = { ...project } as Record<string, unknown>;
  delete target.createdAt;
  delete target.updatedAt;
  delete target.findingRevision;
  return createHash("sha256")
    .update(JSON.stringify([settings, target]))
    .digest("hex")
    .slice(0, 12);
}

export function chatAgentOption(agent: Agent, project: Project): ChatAgent {
  return {
    id: agent.id,
    name: agent.name,
    model: agent.model,
    execution: agent.execution,
    target: project.origin,
    task: taskSummary(agent.task),
    maxMinutes: agent.maxMinutes ?? 0,
    maxCostCents: agent.maxCostCents ?? 0,
    revision: chatAgentRevision(agent, project),
  };
}

function taskSummary(task: string) {
  const sentence = task.trim().split(/(?<=[.!?])\s/)[0]!;
  if (sentence.length <= 200) return sentence;
  const prefix = sentence.slice(0, 197);
  return `${prefix.replace(/\s+\S*$/, "") || prefix}…`;
}
