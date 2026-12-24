// Chooses the machine for one pull request check. The Mac mini is the primary
// machine. GitHub's machines take a check only when another one is already
// waiting for the Mac mini, when the one it is running is stuck, or while a
// release is tested there: together they run out of memory and both slow down.
// A Mac mini that is off leaves its first check waiting, so later checks go to
// GitHub.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const MINI = "lux-mini-feedback";
export const GITHUB = "ubuntu-24.04";
// A check takes about a minute. Its job is stopped after six.
const STUCK_MS = 4 * 60_000;

async function api(path) {
  const response = await fetch(
    `${process.env.GITHUB_API_URL || "https://api.github.com"}/repos/${process.env.GITHUB_REPOSITORY}${path}`,
    {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${process.env.GH_TOKEN}`,
      },
      signal: AbortSignal.timeout(5000),
    },
  );
  if (!response.ok) throw Error(`GitHub returned ${response.status}.`);
  return response.json();
}

export async function route(now = Date.now()) {
  const [{ workflow_runs: runs }, { workflow_runs: releases }] =
    await Promise.all([
      api("/actions/workflows/check.yml/runs?event=pull_request&per_page=30"),
      api("/actions/workflows/queue-integration.yml/runs?per_page=10"),
    ]);
  if (releases.some(({ status }) => status !== "completed"))
    return [GITHUB, "The Mac mini is testing a release."];
  const others = runs.filter(
    ({ id, status }) =>
      status !== "completed" && String(id) !== process.env.GITHUB_RUN_ID,
  );
  const jobs = (
    await Promise.all(others.map(({ id }) => api(`/actions/runs/${id}/jobs`)))
  )
    .flatMap((page) => page.jobs)
    .filter(
      ({ labels, status }) => labels.includes(MINI) && status !== "completed",
    );
  if (jobs.some(({ status }) => status !== "in_progress"))
    return [GITHUB, "Another check is waiting for the Mac mini."];
  if (jobs.some((job) => now - Date.parse(job.started_at) > STUCK_MS))
    return [GITHUB, "The Mac mini's current check is stuck."];
  return [MINI, "The Mac mini has no line."];
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const chosen = process.env.FEEDBACK_RUNNER;
  const [runner, reason] =
    chosen && chosen !== MINI
      ? [chosen, "LUX_FEEDBACK_RUNNER names this machine."]
      : await route().catch((error) => [
          MINI,
          `The line could not be read: ${error.message}`,
        ]);
  console.log(`${runner}: ${reason}`);
  appendFileSync(process.env.GITHUB_OUTPUT, `runner=${runner}\n`);
}
