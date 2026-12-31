import { platformLimitUse, platformLimitWarnings } from "./operator-limits.ts";
import { requireOperator } from "./operator-access.ts";
import { ACTIVE, ensure, UserError } from "./domain.ts";
import { operationalHealth } from "./operation-backlog.ts";
import {
  admitOperationalUsage,
  configuration,
  logConsoleUrl,
  queryAxiom,
  synthetics,
} from "./operator-logs.ts";
import { RUN_PROBLEM_SQL } from "./run-problems.ts";
import type { PostgresStore } from "./postgres.ts";
import {
  OVERVIEW_WINDOWS,
  overviewQuery,
  type OverviewWindow,
} from "./operational-log-inputs.ts";

// Requests from Lux's own checks and cron. Charted apart from people.
const AUTOMATED = `ua in ("lux-synthetics", "vercel-cron/1.0") or ua contains "HeadlessChrome"`;
// A stopped every-minute check is itself a problem.
const QUICK_STALE_MS = 3 * 60000;
const FULL_STALE_MS = 40 * 60000;
// The usage check reports every 6 hours.
const USAGE_STALE_MS = 13 * 60 * 60000;
const RECENT_MS = 15 * 60000;

type Section<T> = { data: T } | { error: string };
interface Check {
  at: string;
  // When it last checked anything. A waiting full result only repeats that.
  checkedAt: string;
  tier: "quick" | "full";
  passed: boolean;
  failed: string[];
  reason?: string;
  durationMs?: number;
  recovery?: "retry started" | "retry failed" | "retry succeeded";
}

const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;
const optional = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.round(value)
    : null;
function slot(value: unknown, start: number, bucket: number) {
  const time = Date.parse(String(value));
  return Number.isFinite(time)
    ? Math.floor((time - start) / (bucket * 1000))
    : -1;
}
async function section<T>(work: () => Promise<T>): Promise<Section<T>> {
  try {
    return { data: await work() };
  } catch (error) {
    // Messages from ensure() are written for operators; others may not be.
    const message =
      error instanceof UserError
        ? error.message
        : "This data is temporarily unavailable.";
    return { error: message };
  }
}

async function traffic(start: number, end: number, bucket: number, n: number) {
  const { dataset, projectId } = configuration();
  const apl = `[${JSON.stringify(dataset)}]
    | where coalesce(tostring(column_ifexists("vercel.projectId", "")), tostring(column_ifexists("projectId", ""))) == ${JSON.stringify(projectId)}
    | where isnotnull(['request.statusCode']) and tostring(['vercel.source']) != "lambda-log"
    | extend s = toint(['request.statusCode']), ua = tostring(['request.userAgent'])
    | extend auto = ${AUTOMATED}
    | summarize people = countif(not(auto) and s < 400), automated = countif(auto and s < 500),
        clientErrors = countif(not(auto) and s >= 400 and s < 500), serverErrors = countif(s >= 500),
        p50 = percentileif(['report.durationMs'], 50, not(auto)), automatedFailures = countif(auto and s >= 500), automatedClientErrors = countif(auto and s >= 400 and s < 500),
        p99 = percentileif(['report.durationMs'], 99, not(auto)), p95 = percentileif(['report.durationMs'], 95, not(auto))
        by bin(_time, ${bucket}s)`;
  const { rows } = await queryAxiom(apl, start, end, n + 2);
  const buckets = Array.from({ length: n }, () => ({
    people: 0,
    automated: 0,
    clientErrors: 0,
    serverErrors: 0,
    p50: null as number | null,
    automatedFailures: 0,
    automatedClientErrors: 0,
    p99: null as number | null,
    p95: null as number | null,
  }));
  for (const row of rows) {
    const target = buckets[slot(row._time, start, bucket)];
    if (!target) continue;
    target.people = number(row.people);
    target.automated = number(row.automated);
    target.clientErrors = number(row.clientErrors);
    target.serverErrors = number(row.serverErrors);
    target.p50 = optional(row.p50);
    target.automatedFailures = number(row.automatedFailures);
    target.automatedClientErrors = number(row.automatedClientErrors);
    target.p99 = optional(row.p99);
    target.p95 = optional(row.p95);
  }
  return buckets;
}

// Keep query strings and dynamic request paths out of the overview.
async function serverFailures(
  start: number,
  end: number,
  bucket: number,
  n: number,
) {
  const { dataset, projectId } = configuration();
  const apl = `[${JSON.stringify(dataset)}]
    | where coalesce(tostring(column_ifexists("vercel.projectId", "")), tostring(column_ifexists("projectId", ""))) == ${JSON.stringify(projectId)}
    | where toint(['request.statusCode']) >= 500 and tostring(['vercel.source']) != "lambda-log"
    | summarize occurrences=count() by status=toint(['request.statusCode']), route=tostring(column_ifexists("request.route", "")), bin(_time, ${bucket}s)
    | order by occurrences desc | take 1000`;
  const { rows } = await queryAxiom(apl, start, end, 1000);
  const groups = Array.from(
    { length: n },
    (): { status: number; route: string; count: number }[] => [],
  );
  for (const row of rows) {
    const list = groups[slot(row._time, start, bucket)];
    if (list && list.length < 3 && number(row.status) >= 500)
      list.push({
        status: number(row.status),
        route: String(row.route ?? "")
          .split("?")[0]!
          .slice(0, 120),
        count: number(row.occurrences),
      });
  }
  return groups;
}

async function problems(start: number, end: number, n: number) {
  const { dataset, projectId } = configuration();
  // A dozen sparkline buckets keep the row count small for every window.
  const bucket = Math.ceil((end - start) / 12000);
  // Group repeated events: request IDs and query strings vary per event.
  const apl = `[${JSON.stringify(dataset)}]
    | where coalesce(tostring(column_ifexists("vercel.projectId", "")), tostring(column_ifexists("projectId", ""))) == ${JSON.stringify(projectId)}
    | where isnotempty(tostring(message)) and (level in ("error", "warning") or toint(['request.statusCode']) >= 500)
    | extend j = parse_json(tostring(message))
    | extend t = coalesce(tostring(j.message), tostring(message))
    | extend t = iff(isnotempty(tostring(j.detail.status)), strcat(t, " ", tostring(j.method), " ", tostring(j.detail.status)), t)
    | extend t = iff(tostring(j.message) == "run.state" and isnotempty(tostring(j.detail.reason)), strcat("Run ended: ", tostring(j.detail.reason)), t)
    | extend t = replace_regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", "{id}", t)
    | extend t = replace_regex("[?][^ ]*", "", t)
    | extend severity = iff(level == "error" or toint(['request.statusCode']) >= 500, "error", "warning")
    | summarize count = count(), last = max(_time) by text = substring(t, 0, 240), severity, bin(_time, ${bucket}s)
    | take 3000`;
  const { rows } = await queryAxiom(apl, start, end, 3000);
  const groups = new Map<
    string,
    {
      text: string;
      severity: "error" | "warning";
      count: number;
      lastSeen: string;
      series: number[];
    }
  >();
  for (const row of rows) {
    const text = String(row.text || "").trim();
    if (!text) continue;
    const severity = row.severity === "error" ? "error" : "warning";
    const key = `${severity}\n${text}`;
    const group = groups.get(key) || {
      text,
      severity,
      count: 0,
      lastSeen: "",
      series: Array.from({ length: 12 }, () => 0),
    };
    const count = number(row.count);
    group.count += count;
    const last = String(row.last || "");
    if (last > group.lastSeen) group.lastSeen = last;
    const index = slot(row._time, start, bucket);
    if (group.series[index] !== undefined) group.series[index] += count;
    groups.set(key, group);
  }
  return [...groups.values()]
    .sort(
      (a, b) =>
        Number(b.severity === "error") - Number(a.severity === "error") ||
        b.lastSeen.localeCompare(a.lastSeen) ||
        b.count - a.count,
    )
    .slice(0, n);
}

async function checks(start: number, end: number, bucket: number, n: number) {
  const dataset = `[${JSON.stringify(synthetics())}]`;
  const [series, recent] = await Promise.all([
    queryAxiom(
      // A waiting full result checks nothing, so it is not counted as a pass.
      `${dataset} | where tier in ("quick", "full") and not(reason startswith "Waiting:") | summarize passed = countif(passed == true), failed = countif(passed == false) by tier, bin(_time, ${bucket}s)`,
      start,
      end,
      n * 2 + 4,
    ),
    // The latest result per tier and the failures in this window. Axiom
    // rejects a where clause that ORs a _time comparison, so name it first.
    queryAxiom(
      `${dataset} | where tier in ("quick", "full") | extend recent = _time > ago(${Math.ceil(FULL_STALE_MS / 60000)}m) | where passed == false or recent
        | project _time, tier, passed, failed, reason, durationMs, recovery=column_ifexists("recovery","") | order by _time desc | take 80`,
      Math.min(start, end - FULL_STALE_MS),
      end,
      80,
    ),
  ]);
  const lanes = {
    quick: Array.from({ length: n }, () => ({ passed: 0, failed: 0 })),
    full: Array.from({ length: n }, () => ({ passed: 0, failed: 0 })),
  };
  for (const row of series.rows) {
    const lane = row.tier === "full" ? lanes.full : lanes.quick;
    const target = lane[slot(row._time, start, bucket)];
    if (!target) continue;
    target.passed += number(row.passed);
    target.failed += number(row.failed);
  }
  const results: Check[] = recent.rows.map((row) => ({
    at: String(row._time),
    checkedAt:
      /^Waiting: .*last full check at (\S+Z)\.$/.exec(
        String(row.reason || ""),
      )?.[1] ?? String(row._time),
    tier: row.tier === "full" ? "full" : "quick",
    passed: row.passed === true,
    ...(row.recovery === "retry started" ||
    row.recovery === "retry failed" ||
    row.recovery === "retry succeeded"
      ? { recovery: row.recovery }
      : {}),
    failed: String(row.failed || "")
      .split(",")
      .map((step) => step.trim())
      .filter(Boolean),
    ...(typeof row.reason === "string" && row.reason
      ? { reason: row.reason.slice(0, 2000) }
      : {}),
    ...(typeof row.durationMs === "number"
      ? { durationMs: Math.round(row.durationMs) }
      : {}),
  }));
  return {
    lanes,
    recovery:
      results.find((c) => c.recovery && Date.parse(c.at) >= start) ?? null,
    latest: {
      quick: results.find((item) => item.tier === "quick") || null,
      full: results.find((item) => item.tier === "full") || null,
    },
    failures: results
      .filter((item) => !item.passed && Date.parse(item.at) >= start)
      .slice(0, 10),
  };
}

// The latest metered database use, from the usage check.
async function databaseUsage(end: number) {
  const value = (name: string, as: "todouble" | "tostring") =>
    `${as}(column_ifexists(${JSON.stringify(name)}, ""))`;
  const { rows } = await queryAxiom(
    `[${JSON.stringify(synthetics())}] | where tier == "usage"
      | project _time, passed, reason = tostring(reason),
        hoursPerDay = ${value("computeHoursPerDay", "todouble")}, budgetHoursPerDay = ${value("computeBudgetPerDay", "todouble")},
        periodHours = ${value("computeHoursPeriod", "todouble")}, periodStart = ${value("computePeriodStart", "tostring")},
        periodEnd = ${value("computePeriodEnd", "tostring")}, meteredAt = ${value("computeMeteredAt", "tostring")}
      | order by _time desc | take 1`,
    end - 24 * 60 * 60000,
    end,
    1,
  );
  const row = rows[0];
  if (!row) return null;
  const hours = (name: string) =>
    typeof row[name] === "number" ? row[name] : null;
  const text = (name: string) => String(row[name] || "") || null;
  return {
    checkedAt: String(row._time),
    passed: row.passed === true,
    ...(row.recovery === "retry started" ||
    row.recovery === "retry failed" ||
    row.recovery === "retry succeeded"
      ? { recovery: row.recovery }
      : {}),
    reason: text("reason")?.slice(0, 2000) ?? null,
    hoursPerDay: hours("hoursPerDay"),
    budgetHoursPerDay: hours("budgetHoursPerDay"),
    periodHours: hours("periodHours"),
    periodStart: text("periodStart"),
    periodEnd: text("periodEnd"),
    meteredAt: text("meteredAt"),
  };
}

async function work(
  store: PostgresStore,
  start: number,
  bucket: number,
  n: number,
  now: number,
) {
  // Saved times are UTC text in one format, so they compare in time order.
  const since = new Date(start).toISOString();
  const [health, runs, current, problems, succeeded, jobs] = await Promise.all([
    operationalHealth(store),
    store.query(
      `SELECT floor((extract(epoch FROM (data->>'createdAt')::timestamptz)*1000-$2)/($1*1000))::int slot,
        count(*)::int started,count(*) FILTER(WHERE data->>'state'='failed' OR ${RUN_PROBLEM_SQL})::int failed
      FROM lux_records WHERE kind='run' AND data->>'createdAt'>=$3 AND data->>'createdAt'<$4
      GROUP BY 1`,
      [bucket, start, since, new Date(now).toISOString()],
    ),
    // Paused runs and unfinished blocked runs do no work until someone
    // resumes or answers them. A blocked run with completedAt has ended.
    store.query(
      `SELECT count(*) FILTER(WHERE data->>'state' NOT IN ('paused','blocked'))::int active,
        count(*) FILTER(WHERE data->>'state' IN ('paused','blocked'))::int waiting
      FROM lux_records WHERE kind='run' AND data->>'state'=ANY($1)
        AND NOT(data->>'state'='blocked' AND data->>'completedAt' IS NOT NULL)`,
      [ACTIVE],
    ),
    store.query(
      `SELECT COALESCE(data->>'stopReason','The agent did not start') AS reason,
        count(*)::int AS runs,count(DISTINCT owner)::int AS accounts
      FROM lux_records WHERE kind='run' AND data->>'createdAt'>=$1
        AND ${RUN_PROBLEM_SQL}
      GROUP BY 1 ORDER BY runs DESC,reason`,
      [since],
    ),
    // In any period: a quiet window says nothing about whether runs work.
    store.query(
      `SELECT max(data->>'completedAt') AS at
      FROM lux_records WHERE kind='run' AND data->>'state'='completed'`,
    ),
    // Operator-visible identifiers only. Customer targets stay with the account.
    store.query(
      `WITH jobs AS (
      SELECT id, data->>'agentId' AS agent, data->>'state' AS state,
        CASE WHEN data->>'state'='queued' THEN COALESCE(data#>>'{continuation,createdAt}',data->>'createdAt') ELSE data->>'createdAt' END AS since,
        COALESCE(data->>'source','unspecified') AS source
      FROM lux_records WHERE kind='run' AND data->>'state'=ANY($1)
        AND data->>'state' NOT IN ('paused','blocked')
    ), ranked AS (
      SELECT *,row_number() OVER (PARTITION BY state,source ORDER BY since,id) AS rank,
        count(*) OVER (PARTITION BY state,source)::int AS amount FROM jobs
    ) SELECT id,agent,state,since,source,amount FROM ranked WHERE rank<=10 ORDER BY since,id`,
      [ACTIVE],
    ),
  ]);
  const started = Array.from({ length: n }, () => ({ started: 0, failed: 0 }));
  for (const row of runs.rows) {
    const target = started[row.slot];
    if (target) {
      target.started = row.started;
      target.failed = row.failed;
    }
  }
  return {
    status: health.status,
    reconciliation: health.reconciliation,
    backlogs: health.backlogs
      .filter((item) => item.pending > 0)
      .map(({ stage, pending, overdue, oldestAgeSeconds }) => ({
        stage,
        pending,
        overdue,
        oldestAgeSeconds,
      })),
    runs: {
      jobs: jobs.rows as {
        id: string;
        agent: string | null;
        state: string;
        since: string;
        source: string;
        amount: number;
        repository?: string;
      }[],
      active: current.rows[0]?.active || 0,
      waiting: current.rows[0]?.waiting || 0,
      lastSucceededAt: (succeeded.rows[0]?.at ?? null) as string | null,
      buckets: started,
      problems: problems.rows as {
        reason: string;
        runs: number;
        accounts: number;
      }[],
    },
  };
}

type Overview = Awaited<ReturnType<typeof buildOverview>>;
async function buildOverview(store: PostgresStore, window: OverviewWindow) {
  const { minutes, bucket } = OVERVIEW_WINDOWS[window];
  // Buckets end at the current bucket, so the newest one is still filling.
  const bucketMs = bucket * 1000;
  const n = Math.round((minutes * 60) / bucket);
  const now = Date.now();
  const end = (Math.floor(now / bucketMs) + 1) * bucketMs;
  const start = end - n * bucketMs;
  const axiom = !!process.env.AXIOM_QUERY_TOKEN;
  const unavailable = {
    error: "Set AXIOM_QUERY_TOKEN in the deployment to load this.",
  };
  // Compare the same elapsed portion of both aligned windows.
  const previousStart = start - n * bucketMs;
  const previousEnd = now - n * bucketMs;
  const [
    requests,
    issues,
    synthetic,
    usage,
    background,
    limits,
    failures,
    previous,
    previousRuns,
  ] = await Promise.all([
    axiom
      ? section(() => traffic(start, now, bucket, n))
      : Promise.resolve(unavailable),
    axiom
      ? section(() => problems(start, end, 8))
      : Promise.resolve(unavailable),
    axiom
      ? section(() => checks(start, end, bucket, n))
      : Promise.resolve(unavailable),
    axiom ? section(() => databaseUsage(end)) : Promise.resolve(unavailable),
    section(() => work(store, start, bucket, n, now)),
    section(() => platformLimitUse(store)),
    axiom
      ? section(() => serverFailures(start, now, bucket, n))
      : Promise.resolve(unavailable),
    axiom
      ? section(() => traffic(previousStart, previousEnd, bucket, n))
      : Promise.resolve(unavailable),
    section(async () =>
      Number(
        (
          await store.query(
            `SELECT count(*)::int AS total FROM lux_records WHERE kind='run' AND data->>'createdAt'>=$1 AND data->>'createdAt'<$2`,
            [
              new Date(previousStart).toISOString(),
              new Date(previousEnd).toISOString(),
            ],
          )
        ).rows[0]?.total,
      ),
    ),
  ]);
  return {
    window,
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    bucketSeconds: bucket,
    generatedAt: new Date(now).toISOString(),
    refreshSeconds: OVERVIEW_WINDOWS[window].ttl,
    status: assess(
      now,
      start,
      bucket,
      requests,
      synthetic,
      usage,
      background,
      limits,
    ),
    failures,
    comparison: {
      start: new Date(previousStart).toISOString(),
      end: new Date(previousEnd).toISOString(),
      traffic: previous,
      runs: previousRuns,
    },
    traffic: requests,
    problems: issues,
    synthetics: synthetic,
    databaseUsage: usage,
    work: background,
    limits,
    consoleUrl: logConsoleUrl(),
  };
}

// One owner for "is Lux healthy?" so the page and agents agree.
function assess(
  now: number,
  start: number,
  bucket: number,
  requests: Section<Awaited<ReturnType<typeof traffic>>>,
  synthetic: Section<Awaited<ReturnType<typeof checks>>>,
  usage: Section<Awaited<ReturnType<typeof databaseUsage>>>,
  background: Section<Awaited<ReturnType<typeof work>>>,
  limits: Section<Awaited<ReturnType<typeof platformLimitUse>>>,
) {
  const problems: string[] = [];
  const warnings: string[] = [];
  if ("data" in limits) {
    const { reached, close } = platformLimitWarnings(limits.data);
    problems.push(...reached);
    warnings.push(...close);
  }
  if ("data" in synthetic) {
    const { quick, full } = synthetic.data.latest;
    if (!quick || now - Date.parse(quick.at) > QUICK_STALE_MS)
      problems.push("Synthetic checks stopped reporting.");
    for (const check of [quick, full])
      if (check && !check.passed)
        problems.push(
          `Synthetic check failing: ${check.failed.join(", ") || "time limit"}.`,
        );
    // An old result that passed is not read, so none at all is also late.
    if (!full || now - Date.parse(full.at) > FULL_STALE_MS)
      warnings.push("The API, MCP and sign-in check stopped reporting.");
  }
  if ("data" in requests) {
    const recentFrom = Math.floor((now - RECENT_MS - start) / (bucket * 1000));
    let recent = 0;
    let earlier = 0;
    requests.data.forEach((item, index) => {
      if (index >= recentFrom) recent += item.serverErrors;
      else earlier += item.serverErrors;
    });
    if (recent)
      problems.push(
        `${recent} server ${recent === 1 ? "error" : "errors"} in the last 15 minutes.`,
      );
    else if (earlier)
      warnings.push(
        `${earlier} server ${earlier === 1 ? "error" : "errors"} earlier in this period.`,
      );
  }
  if ("data" in usage) {
    if (!usage.data || now - Date.parse(usage.data.checkedAt) > USAGE_STALE_MS)
      warnings.push("The database usage check stopped reporting.");
    else if (!usage.data.passed)
      warnings.push(
        usage.data.hoursPerDay !== null &&
          usage.data.budgetHoursPerDay !== null &&
          usage.data.hoursPerDay > usage.data.budgetHoursPerDay
          ? `The database is using ${usage.data.hoursPerDay} compute hours a day, over its ${usage.data.budgetHoursPerDay}-hour budget.`
          : "The database usage check is failing.",
      );
  }
  if ("data" in background && background.data.runs.problems.length) {
    const { problems: reasons } = background.data.runs;
    const runs = reasons.reduce((sum, item) => sum + item.runs, 0);
    warnings.push(
      `Lux could not finish ${runs} ${runs === 1 ? "run" : "runs"} in this period. ${reasons.length > 1 ? "Most common: " : ""}${reasons[0]!.reason.replace(/\.$/, "")}.`,
    );
  }
  if ("data" in background && background.data.status !== "healthy")
    warnings.push(
      background.data.backlogs.some((item) => item.overdue)
        ? "Background work is behind."
        : "Background reconciliation has not finished recently.",
    );
  const missing = [requests, synthetic, usage, background, limits].some(
    (item) => "error" in item,
  );
  const level = problems.length
    ? "problem"
    : warnings.length
      ? "warning"
      : missing
        ? "unknown"
        : "ok";
  return {
    level,
    headline:
      problems[0] ||
      warnings[0] ||
      // Says only what is checked. No check starts a run.
      (missing
        ? "Some data is unavailable."
        : "Site, API, MCP and sign-in checks pass."),
    details: [...problems, ...warnings].slice(1),
  } as const;
}

// Shared by every viewer of a window. A rejected build is not cached.
const cache = new Map<
  OverviewWindow,
  { expires: number; value: Promise<Overview> }
>();
export async function readOperatorOverview(
  store: PostgresStore,
  raw: unknown,
  access?: { owner: string; scopes: string[] },
) {
  await requireOperator(store, "read");
  ensure(
    !access ||
      (access.owner === store.owner && access.scopes.includes("observe")),
    "An observe scope is required.",
    403,
  );
  const { window } = overviewQuery.parse(raw);
  const hit = cache.get(window);
  if (hit && hit.expires > Date.now()) return hit.value;
  // Every miss spends quota, so a runaway client stops at the daily limit.
  await admitOperationalUsage(store, "overview", 1, 20, 4000);
  const value = buildOverview(store, window);
  cache.set(window, {
    expires: Date.now() + OVERVIEW_WINDOWS[window].ttl * 1000,
    value,
  });
  value.catch(() => cache.delete(window));
  return value;
}
