import { createHash } from "node:crypto";
import { agentSchema, projectSchema } from "./domain.ts";
import type { Agent, Project } from "./domain.ts";
import type { ChatAgent } from "./chat-run.ts";

export function chatAgentRevision(agent: Agent, project: Project) {
  // API list decorations and live counters are not approved configuration.
  // Pick saved fields without parsing: legacy records must not gain defaults.
  const settings = configuration(agent, [
    ...Object.keys(agentSchema.shape),
    "id",
    "archivedAt",
    "nativeRegression",
    "regression",
  ]);
  const target = configuration(project, [
    ...Object.keys(projectSchema.shape),
    "id",
    "repairSettings",
  ]);
  return createHash("sha256")
    .update(
      JSON.stringify([settings, target], (_key, value) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((key) => [key, value[key]]),
            )
          : value,
      ),
    )
    .digest("hex")
    .slice(0, 12);
}

function configuration(record: object, fields: string[]) {
  return Object.fromEntries(
    Object.entries(record).filter(([key]) => fields.includes(key)),
  );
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
