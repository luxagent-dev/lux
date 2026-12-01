export function controlsQueue(name, event) {
  if (name === "workflow_dispatch") return true;
  if (name === "pull_request_target") {
    if (event.pull_request?.base.ref !== "main") return false;
    if (event.action === "closed" && event.pull_request.merged) return false;
    return (
      event.action !== "labeled" ||
      ["queue:ready", "queue:retry"].includes(event.label?.name)
    );
  }
  if (name === "workflow_run") {
    const run = event.workflow_run;
    if (
      [
        ".github/workflows/queue-integration.yml",
        ".github/workflows/queue-release.yml",
      ].includes(run?.path)
    )
      return run.head_branch === "main";
    return (
      run?.path === ".github/workflows/check.yml" &&
      ((run.event === "push" && run.head_branch === "main") ||
        run.pull_requests?.some(
          (p) =>
            p.base.ref === "main" && !p.head.ref.startsWith("lux-queue/batch/"),
        ))
    );
  }
  return false;
}
