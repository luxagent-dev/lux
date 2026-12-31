import { log } from "./operational-logs.ts";
import {
  connectionNameWarning,
  hostedPolicyError,
  nativePolicyError,
} from "./native-execution.ts";
import type { Storage } from "./storage.ts";
import { runScope, scopeOverlap, UserError } from "./domain.ts";
import { newestCommit } from "./github-source.ts";
import { projectCommit } from "./private-repositories.ts";
import { PostgresStore } from "./postgres.ts";
import { projectRepository } from "./repository-address.ts";
import type { Agent, Project } from "./domain.ts";
import { safeRequest } from "./network.ts";
import { softwareSecretName } from "./software-plan.ts";
import { activeLuxTest } from "./self-test.ts";
import { loginScopeError, usesLogin } from "./scope.ts";
import { LOGIN_CREDENTIAL } from "./login-credentials.ts";
import { executionCheck, modelRuntimeCheck } from "./execution-readiness.ts";

export interface PreflightCheck {
  label: string;
  status: "pass" | "warning" | "fail";
  detail: string;
}

export async function preflight(
  store: Storage,
  agentId: string,
  credentialPresent: (project: Project, names: string[]) => Promise<boolean>,
  // Hosted Lux runs every agent that is not on a local worker in the hosted
  // sandbox; the local runner decides by the agent's mode.
  // A caller that already read the agent and its project passes them.
  {
    hostedServer = false,
    saved,
  }: {
    hostedServer?: boolean;
    saved?: { agent: Agent; project: Project };
  } = {},
) {
  const savedAgent = saved?.agent ?? (await store.get("agent", agentId));
  const agent = {
    ...savedAgent,
    mode:
      savedAgent.execution === "local_worker" && savedAgent.mode === "vanilla"
        ? ("coverage" as const)
        : savedAgent.mode,
  };
  const project =
    saved?.project ?? (await store.get("project", agent.projectId));
  const repository = projectRepository(project);
  if (agent.archivedAt) {
    const checks: PreflightCheck[] = [
      {
        label: "Agent",
        status: "fail",
        detail: "Restore this agent before running it.",
      },
    ];
    return { agent, project, checks, ready: false };
  }

  const active = await store.active();
  const selfTestActive = activeLuxTest(active);
  const ownRun = active.find((run) => run.agentId === agentId);
  const source =
    repository && !agent.connectorId
      ? await (
          store instanceof PostgresStore
            ? projectCommit(store, project, agent.branch)
            : newestCommit(repository, agent.branch)
        ).then(
          (result) => ({ repository, ...result }),
          (error: unknown) => ({ error }),
        )
      : undefined;
  const investigation = source && !("error" in source) ? source : undefined;
  const overlapping = active.find((run) =>
    scopeOverlap({ agent, project, investigation }, runScope(run)),
  );
  // Hosted Lux checks API tokens separately; they have their own rules.
  const credentialNames =
    agent.mode === "vanilla"
      ? []
      : [
          ...(usesLogin(agent.task) ? [LOGIN_CREDENTIAL] : []),
          ...(agent.software?.credentials.map((item) =>
            softwareSecretName(item.variable),
          ) ?? []),
        ];
  const policyError = hostedServer
    ? hostedPolicyError(agent)
    : agent.execution === "openai_hosted" ||
        (agent.execution !== "local_worker" &&
          agent.mode === "vanilla" &&
          !agent.regression)
      ? nativePolicyError(agent)
      : undefined;
  const connectionWarning =
    agent.execution === "openai_hosted" ||
    (hostedServer && agent.execution !== "local_worker")
      ? connectionNameWarning(project.mcps, agent.mcpTools)
      : undefined;
  const checks: PreflightCheck[] = [
    ...(connectionWarning
      ? [
          {
            label: "Tool connections",
            status: "warning" as const,
            detail: connectionWarning,
          },
        ]
      : []),
    ...(policyError
      ? [
          {
            label: "Access restrictions",
            status: "fail" as const,
            detail: policyError,
          },
        ]
      : []),
    ...(agent.connectorId
      ? [
          {
            label: "Execution",
            status: "pass" as const,
            detail: "Private connector selected.",
          },
        ]
      : [executionCheck(agent.execution), modelRuntimeCheck(agent.model)]),
    ...(usesLogin(agent.task) && agent.mode !== "vanilla"
      ? [
          {
            label: "Login scope",
            status: loginScopeError(agent)
              ? ("fail" as const)
              : ("pass" as const),
            detail:
              loginScopeError(agent) || "The scope permits login submission.",
          },
        ]
      : []),
    ...(agent.regression
      ? [
          {
            label: "Saved procedure",
            status:
              project.origin === agent.regression.origin
                ? ("pass" as const)
                : ("fail" as const),
            detail:
              project.origin === agent.regression.origin
                ? `${agent.regression.steps.length} saved actions and one expectation, checked by a native OpenAI agent.`
                : "The regression target origin changed. Save a new test for this target.",
          },
        ]
      : []),
    {
      label: "Projected cost limit",
      status: agent.maxCostCents && agent.maxCostCents > 0 ? "pass" : "fail",
      detail:
        agent.maxCostCents && agent.maxCostCents > 0
          ? `This run has a $${(agent.maxCostCents / 100).toFixed(2)} projected cost limit.`
          : "Set a projected cost limit before starting a run.",
    },
    {
      label: "Test scope",
      status:
        agent.mode === "vanilla" ||
        agent.rules.some((rule) => rule.purpose === "test") ||
        agent.mcpTools.length ||
        agent.software?.commands.length
          ? "pass"
          : "fail",
      detail: repository
        ? "The agent reads the code. It does not install or run it."
        : agent.mode === "vanilla"
          ? "The hosted agent can use shell and network access."
          : `${agent.rules.length} path rules, ${agent.mcpTools.length} MCP tools, and ${agent.software?.commands.length ?? 0} software commands`,
    },
    {
      label: "Run conflict",
      status:
        selfTestActive || ownRun ? "fail" : overlapping ? "warning" : "pass",
      detail: selfTestActive
        ? "A Lux test run is active. Wait for it to end before starting another run."
        : ownRun
          ? `This agent has unfinished run ${ownRun.id}. Stop that run or wait for it to end.`
          : overlapping
            ? `${overlapping.snapshot.agent.name} has unfinished run ${overlapping.id} with an overlapping scope. This run will wait and start after it ends.`
            : "No overlapping active run was found.",
    },
    {
      label: "Credentials",
      status:
        !credentialNames.length ||
        (await credentialPresent(project, credentialNames))
          ? "pass"
          : "fail",
      detail: credentialNames.length
        ? "All configured target credentials must be present."
        : "This project does not require a stored credential.",
    },
  ];
  if (agent.connectorId) {
    checks.push({
      label: "Target access",
      status: "warning",
      detail:
        "Target access will be checked from the private connector when the run starts.",
    });
  } else if (source)
    checks.push({
      label: "Repository access",
      ...(!("error" in source)
        ? {
            status: "pass" as const,
            detail: `Lux can read ${repository}, branch ${source.branch}, at commit ${source.commit.slice(0, 7)}.`,
          }
        : source.error instanceof UserError
          ? { status: "fail" as const, detail: source.error.message }
          : {
              status: "warning" as const,
              detail:
                "GitHub did not answer. The run will try again when it starts.",
            }),
    });
  else
    try {
      const response = await safeRequest(project.origin, {
        method: "HEAD",
        allowLocal: project.allowLocal,
      });
      checks.push({
        label: "Target access",
        status: "pass",
        detail: `The target answered with HTTP ${response.status}. Browser controls have not been tested.`,
      });
    } catch (error) {
      log.warn("A launch check could not reach the target", {
        agentId: agent.id,
        error,
      });
      checks.push({
        label: "Target access",
        status: "warning",
        detail:
          "Lux could not reach the target with a HEAD request. The target can still permit browser or GET access.",
      });
    }
  return {
    agent,
    project,
    checks,
    ready: !checks.some((check) => check.status === "fail"),
  };
}
