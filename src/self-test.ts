import { ensure } from "./domain.ts";
import type { Run, AgentInput } from "./domain.ts";
import { scheduleEnabled } from "./schedule.ts";

const runCreationPaths = [
  /^\/api\/(?:v1\/)?agents\/[a-f0-9-]+\/runs\/?$/,
  /^\/api\/(?:v1\/)?findings\/[a-f0-9-]+\/verify-fix\/?$/,
  /^\/api\/(?:v1\/)?runs\/[a-f0-9-]+\/continue\/?$/,
];

function luxOrigin() {
  return process.env.APP_ORIGIN && new URL(process.env.APP_ORIGIN).origin;
}

export function activeLuxTest(runs: Run[]) {
  const origin = luxOrigin();
  return Boolean(
    origin && runs.some((run) => run.snapshot.project.origin === origin),
  );
}

export function guardLuxTestSchedule(
  runs: Run[],
  agent: Pick<AgentInput, "intervalMinutes" | "cronExpression">,
) {
  ensure(
    !activeLuxTest(runs) || !scheduleEnabled(agent),
    "A Lux test run is active. Wait for it to end before enabling a schedule.",
    409,
  );
}

export function startsLuxRun(url: URL, method: string) {
  return (
    method === "POST" &&
    url.origin === luxOrigin() &&
    runCreationPaths.some((path) => path.test(url.pathname))
  );
}

export function startsLuxRunThroughMcp(url: URL, tool: string) {
  return (
    url.origin === luxOrigin() &&
    url.pathname === "/mcp" &&
    [
      "lux_post_agents_by_id_runs",
      "lux_post_findings_by_id_verify_fix",
      "lux_post_runs_by_id_continue",
    ].includes(tool)
  );
}
