import { logSearchSchema } from "./operational-log-inputs.ts";
export { logSearchSchema } from "./operational-log-inputs.ts";
import { ensure, UserError } from "./domain.ts";
import { OperatorLogsError } from "./http-errors.ts";
import { operationalLogs, logDetail } from "./operational-logs.ts";
import { operationalTelemetry } from "./observability.ts";
import type { PostgresStore } from "./postgres.ts";

// Atomic, deployment-wide admission. Repeated calls consume quota; no retries.
export async function admitOperationalUsage(
  store: Pick<PostgresStore, "query">,
  key: string,
  count: number,
  perMinute: number,
  perDay: number,
  message = "Platform log limit reached. Open Axiom or try again later.",
) {
  const result = await store.query(
    `
    INSERT INTO lux_operational_limits(owner,daily_count,window_count)
    VALUES($1,$2,$2)
    ON CONFLICT(owner) DO UPDATE SET
      day=CURRENT_DATE,
      daily_count=CASE WHEN lux_operational_limits.day<CURRENT_DATE THEN $2 ELSE lux_operational_limits.daily_count+$2 END,
      window_start=CASE WHEN lux_operational_limits.window_start<now()-interval '1 minute' THEN now() ELSE lux_operational_limits.window_start END,
      window_count=CASE WHEN lux_operational_limits.window_start<now()-interval '1 minute' THEN $2 ELSE lux_operational_limits.window_count+$2 END
    WHERE (lux_operational_limits.day<CURRENT_DATE OR lux_operational_limits.daily_count+$2<=$4)
      AND (lux_operational_limits.window_start<now()-interval '1 minute' OR lux_operational_limits.window_count+$2<=$3)
    RETURNING daily_count`,
    [key, count, perMinute, perDay],
  );
  ensure(result.rowCount === 1, message, 429);
}
export const admitOperationalQuery = (store: PostgresStore) =>
  admitOperationalUsage(store, "search", 1, 10, 200);
export function logConsoleUrl() {
  try {
    const url = new URL(
      process.env.LUX_LOG_CONSOLE_URL || "https://app.axiom.co/",
    );
    if (url.origin !== "https://app.axiom.co" || url.username || url.password)
      throw Error();
    return url.toString();
  } catch {
    return "https://app.axiom.co/";
  }
}
export function configuration() {
  const dataset = process.env.LUX_AXIOM_DATASET || "vercel";
  ensure(
    /^[A-Za-z0-9_-]{1,128}$/.test(dataset),
    "Log dataset configuration is invalid.",
    503,
  );
  const origin = new URL(
    process.env.LUX_AXIOM_ORIGIN || "https://us-east-1.aws.edge.axiom.co",
  );
  ensure(
    origin.protocol === "https:" &&
      /^(?:[a-z0-9-]+\.)*axiom\.co$/.test(origin.hostname) &&
      !origin.username &&
      !origin.password &&
      origin.pathname === "/" &&
      !origin.search &&
      !origin.hash,
    "Log query configuration is invalid.",
    503,
  );
  const projectId =
    process.env.VERCEL_PROJECT_ID || process.env.LUX_LOG_PROJECT_ID;
  ensure(
    projectId && /^prj_[A-Za-z0-9]+$/.test(projectId),
    "Configure LUX_LOG_PROJECT_ID for platform log search.",
    503,
  );
  return { dataset, origin, projectId };
}
export function synthetics() {
  const dataset = process.env.LUX_SYNTHETICS_DATASET || "lux-synthetics";
  ensure(
    /^[A-Za-z0-9_-]{1,128}$/.test(dataset),
    "Synthetic check dataset configuration is invalid.",
    503,
  );
  return dataset;
}
const MAX_SEARCH_DAYS = 7;
const SEARCH_SECONDS = 15;
export function operatorLogsStatus() {
  const dataset = process.env.LUX_AXIOM_DATASET || "vercel";
  return {
    consoleUrl: logConsoleUrl(),
    dataset,
    searchConfigured:
      !!process.env.AXIOM_QUERY_TOKEN &&
      !!(process.env.VERCEL_PROJECT_ID || process.env.LUX_LOG_PROJECT_ID),
    collection: operationalLogs().status(),
    traces: operationalTelemetry().status(),
    limits: {
      maxQueryHours: MAX_SEARCH_DAYS * 24,
      maxResults: 200,
      defaultQueryMinutes: 15,
      searchesPerMinute: 10,
      searchesPerDay: 200,
    },
    // These counters belong to this process, not the whole deployment.
    counterScope: "process",
  };
}
// Runs one fixed, server-built APL query. Bounded time, response size and rows.
// Callers never pass user-written APL; they build it from validated input.
export async function queryAxiom(
  apl: string,
  start: number,
  end: number,
  maxRows: number,
  seconds = 5,
) {
  const { origin, dataset } = configuration();
  if (!process.env.AXIOM_QUERY_TOKEN)
    throw new OperatorLogsError(
      "Log search is not configured. Set AXIOM_QUERY_TOKEN in the deployment, or open Axiom.",
    );
  const response = await fetch(
    new URL("/v1/query/_apl?format=tabular", origin),
    {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(seconds * 1000),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.AXIOM_QUERY_TOKEN}`,
      },
      body: JSON.stringify({
        apl,
        startTime: new Date(start).toISOString(),
        endTime: new Date(end).toISOString(),
      }),
    },
  );
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403)
      throw new OperatorLogsError(
        `Axiom rejected AXIOM_QUERY_TOKEN. Set an Advanced API token that can query ${dataset} and ${synthetics()}, then release Lux to apply it.`,
      );
    throw new OperatorLogsError(`Axiom returned ${response.status}.`);
  }
  // Bound response memory even if a provider returns too much data.
  const reader = response.body!.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 2097152)
        throw new OperatorLogsError(
          "The matching logs are too large to return. Use a lower limit or a narrower search.",
        );
      parts.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const body = JSON.parse(Buffer.concat(parts).toString()) as {
    status?: { isPartial?: boolean };
    tables?: { fields: { name: string }[]; columns: unknown[][] }[] | null;
  };
  // Axiom sends a status but no tables when a period has no saved logs.
  if (body.status && !body.tables)
    return { rows: [], partial: !!body.status.isPartial };
  ensure(
    Array.isArray(body.tables),
    "Axiom returned an invalid response.",
    502,
  );
  const rows = body.tables
    .flatMap((table) => {
      ensure(
        Array.isArray(table.fields) && Array.isArray(table.columns),
        "Axiom returned an invalid response.",
        502,
      );
      return Array.from(
        { length: Math.min(table.columns[0]?.length || 0, maxRows) },
        (_, row) =>
          Object.fromEntries(
            table.fields.map((field, col) => [
              field.name,
              table.columns[col]?.[row],
            ]),
          ),
      );
    })
    .slice(0, maxRows);
  return { rows, partial: !!body.status?.isPartial };
}
export async function searchOperationalLogs(raw: unknown) {
  const input = logSearchSchema.parse(raw);
  const { dataset, projectId } = configuration();
  const end = input.end ? Date.parse(input.end) : Date.now();
  const start = input.start ? Date.parse(input.start) : end - 15 * 60000;
  ensure(
    start < end && end - start <= MAX_SEARCH_DAYS * 86400000,
    `Choose a log window of at most ${MAX_SEARCH_DAYS} days.`,
  );
  // No caller-supplied APL. Literals use JSON escaping; dataset/columns are fixed.
  // Parse both Vercel's JSON-in-message envelope and direct structured events.
  // A column can exist in a mixed dataset while being empty on a direct event.
  let apl = `[${JSON.stringify(dataset)}] | where coalesce(tostring(column_ifexists("vercel.projectId", "")), tostring(column_ifexists("projectId", ""))) == ${JSON.stringify(projectId)}`;
  if (input.text)
    apl += ` | where tostring(column_ifexists("message", "")) contains ${JSON.stringify(input.text)}`;
  apl += ` | extend lux = parse_json(tostring(column_ifexists("message", "")))`;
  for (const key of [
    "runId",
    "requestId",
    "level",
    "service",
    "environment",
  ] as const)
    if (input[key])
      apl += ` | where coalesce(tostring(lux.${key}), tostring(column_ifexists(${JSON.stringify(key)}, ""))) == ${JSON.stringify(input[key])}`;
  apl += ` | order by _time desc | take ${input.limit}`;
  try {
    const result = await queryAxiom(
      apl,
      start,
      end,
      input.limit,
      SEARCH_SECONDS,
    );
    const events = result.rows.map(
      (row) => logDetail(row) as Record<string, unknown>,
    );
    return {
      events,
      partial: result.partial,
      limitReached: events.length >= input.limit,
      limit: input.limit,
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      consoleUrl: logConsoleUrl(),
    };
  } catch (error) {
    if (error instanceof OperatorLogsError) throw error;
    if (error instanceof Error && error.name === "TimeoutError")
      throw new OperatorLogsError(
        `Axiom did not answer within ${SEARCH_SECONDS} seconds. Try a shorter time window.`,
      );
    throw new OperatorLogsError(
      error instanceof UserError
        ? "Axiom sent an answer that Lux could not read. Open Axiom or try again later."
        : "Lux could not reach Axiom. Open Axiom or try again later.",
    );
  }
}
