import * as z from "zod";
import { ensure, targetOrigins } from "./domain.ts";
import type { Run } from "./domain.ts";
import { httpUrl } from "./http-url.ts";

const originsInput = z
  .array(
    httpUrl.refine((value) => new URL(value).origin === value, { abort: true }),
  )
  .min(1)
  .max(100);

function runOrigins(run: Run) {
  const { project, agent } = run.snapshot;
  return [
    ...targetOrigins(run.snapshot),
    ...(project.mcps ?? [])
      .filter((connection) =>
        agent.mcpTools.some((tool) => tool.startsWith(connection.name + "/")),
      )
      .map((connection) => new URL(connection.url).origin),
  ];
}

// An older lux command starts connector workers without the approved origins.
// Such a run is held to the origins it started with. Other workers have no limit.
export function connectorTargetPolicy(
  value: string | undefined,
  approvalMissing?: () => void,
) {
  let origins =
    value === undefined
      ? undefined
      : new Set(originsInput.parse(JSON.parse(value)));
  const allows = (origin: string) => !origins || origins.has(origin);
  const checkOrigin = (origin: string) =>
    ensure(
      allows(origin),
      "The customer host has not approved this run target.",
      403,
    );
  return {
    allows,
    checkOrigin,
    checkRun(run: Run) {
      if (!origins && run.snapshot.agent.connectorId) {
        origins = new Set(runOrigins(run));
        approvalMissing?.();
      }
      for (const origin of runOrigins(run)) checkOrigin(origin);
    },
  };
}

export type ConnectorTargetPolicy = ReturnType<typeof connectorTargetPolicy>;
