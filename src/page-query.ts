export function findingFilters(query: URLSearchParams, project = false) {
  const params = new URLSearchParams(query);
  params.delete("workspaceOwner");
  if (project) params.delete("projectId");
  if (params.get("sort") === "default") params.delete("sort");
  if (params.get("createdPeriod") === "all") params.delete("createdPeriod");
  if (!params.has("createdPeriod")) params.delete("timeZone");
  if (
    params.get("snooze") === "active" &&
    params.get("feedStatus") === "needs_review"
  ) {
    params.delete("snooze");
    params.delete("feedStatus");
  }
  return listQuery(params);
}

export function listQuery(params: URLSearchParams) {
  const words = params.get("search");
  params.delete("search");
  return (
    (params.size ? "?" + params : "") +
    (words ? "#?" + new URLSearchParams({ search: words }) : "")
  );
}

export function clearConnectionResult(query: URLSearchParams) {
  takeConnectionRestart(query);
  if (["cancelled", "failed"].includes(query.get("linear") ?? ""))
    query.delete("linear");
  if (query.get("github") === "fixes") {
    query.delete("github");
    query.delete("fixProjectId");
  }
  if (query.get("github") === "connected") {
    query.delete("github");
    query.delete("agentId");
  }
  if (query.get("linear") === "connected") {
    query.delete("linear");
    query.delete("findingId");
  }
  if (
    ["repositories", "cancelled", "failed", "requested"].includes(
      query.get("github") ?? "",
    )
  )
    query.delete("github");
}

export function takeConnectionRestart(query: URLSearchParams) {
  if (query.get("github") === "restart-repositories") {
    query.delete("github");
    return "repositories";
  }
  for (const provider of ["github", "linear"] as const) {
    if (query.get(provider) === "restart") {
      query.delete(provider);
      if (provider === "github") {
        const from = query.get("restartFrom");
        query.delete("restartFrom");
        if (from === "agents") return "investigation";
        if (from === "agent" || from === "finding") return "fixes";
      }
      return provider;
    }
  }
}
