import { useEffect, useState } from "react";
import type { FindingQueueDetail, Route, State } from "./model.ts";

export function fixesStart(
  params: URLSearchParams,
  route: Route,
  projectId?: string,
) {
  if (route.name === "agent" || route.name === "finding") {
    params.set("restartFrom", route.name);
    params.set("restartId", route.id);
    params.set("fixesFrom", route.name);
    params.set("fixesId", route.id);
  } else if (route.name === "workspace" && projectId) {
    params.set("fixesFrom", "project");
    params.set("fixesId", projectId);
  }
}

// Wait for the original record to load under the current permissions.
function returnedFixProject(
  route: Route,
  state: State,
  detail: FindingQueueDetail | undefined,
  projectId: string,
) {
  if (route.name === "workspace" && route.section === "general")
    return /^[a-f0-9-]{36}$/i.test(projectId) ? projectId : undefined;
  if (route.name === "agent") {
    const agent = state.agents.find((item) => item.id === route.id);
    if (
      agent &&
      !state.projects.find((item) => item.id === agent.projectId)
        ?.privateRepository
    )
      return agent.projectId;
  }
  if (
    route.name === "finding" &&
    detail?.finding.id === route.id &&
    detail.canVerify
  )
    return detail.finding.projectId;
}

// Capture the result before the dashboard cleans the address. A navigation
// cancels a pending return if the person moves on before the record loads.
export function useFixesReturn(
  route: Route,
  state: State | undefined,
  detail: FindingQueueDetail | undefined,
  open: (projectId: string) => void,
) {
  const [pending, setPending] = useState<{ projectId: string }>();
  useEffect(() => {
    if (!pending || !state) return;
    if (state.permissions && !state.permissions.includes("admin")) {
      setPending(undefined);
      return;
    }
    const projectId = returnedFixProject(
      route,
      state,
      detail,
      pending.projectId,
    );
    if (!projectId) return;
    setPending(undefined);
    open(projectId);
  }, [pending, route, state, detail, open]);
  return setPending;
}
