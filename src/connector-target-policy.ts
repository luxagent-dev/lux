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

export function connectorTargetPolicy(value: string | undefined) {
  if (value === undefined) return undefined;
  const origins = new Set(originsInput.parse(JSON.parse(value)));
  const allows = (origin: string) => origins.has(origin);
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
      for (const origin of targetOrigins(run.snapshot)) checkOrigin(origin);
      for (const connection of run.snapshot.project.mcps ?? []) {
        if (
          run.snapshot.agent.mcpTools.some((tool) =>
            tool.startsWith(connection.name + "/"),
          )
        )
          checkOrigin(new URL(connection.url).origin);
      }
    },
  };
}

export type ConnectorTargetPolicy = NonNullable<
  ReturnType<typeof connectorTargetPolicy>
>;
