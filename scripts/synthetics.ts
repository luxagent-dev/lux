// Production synthetic checks for a long-running host such as the Mac mini.
//
//   node scripts/synthetics.ts quick     every minute: liveness and public pages
//   node scripts/synthetics.ts full      every minute, when due: API, MCP, sign-in and pages
//   node scripts/synthetics.ts usage     every 6 hours: database compute hours
//   node scripts/synthetics.ts install   load every schedule into launchd (macOS)
//   node scripts/synthetics.ts uninstall
//   node scripts/synthetics.ts status    print the latest results
//
// The checks never start runs. The API token must not hold the run scope, and
// the full check refuses to continue if any active token on the account does.
// Each pass sends one event to Axiom. Axiom monitors alert when an event
// reports a failure, and when events stop arriving because this host stopped.
//
// The full check signs in and writes, which keeps the production database
// awake for about six minutes. So it runs only when something may have
// changed, read from the deployment ID on the cached homepage:
//
// | Facts                                              | Full pass        |
// | no earlier run, or its state cannot be read        | run              |
// | a deployment ID that differs from the last run's   | run              |
// | the last run failed, 30 minutes ago or more        | run              |
// | the last run was 24 hours ago or more              | run              |
// | no deployment ID, last run 30 minutes ago or more  | run              |
// | otherwise, last event 30 minutes ago or more       | waiting result   |
// | otherwise                                          | nothing          |
//
// A waiting result marks every step skipped, so the monitor, which expects a
// full result every 40 minutes, still knows this host is running.
//
// The usage check reads the compute hours Neon metered for the production
// database, through the Vercel CLI signed in on this host. It only reads, and
// it never reaches the database. It fails when the last day ran over budget.
// The Axiom monitor emails for each failed event and again once it clears, so
// this runs every 6 hours rather than sending that pair every hour.
import { randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  rm,
  statfs,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";

const tiers = ["quick", "full", "usage"] as const;
type Tier = (typeof tiers)[number];
type Outcome = {
  name: string;
  status: "passed" | "failed" | "skipped";
  ms: number;
  detail?: string;
};
// facts: measured values sent with the event, so they can be charted.
type Context = {
  failureDir: string;
  facts: Record<string, string | number>;
};

const home =
  process.env.LUX_SYNTHETIC_DIR || join(homedir(), ".lux-synthetics");
const origin = new URL(
  process.env.LUX_SYNTHETIC_ORIGIN || "https://luxagent.dev",
).origin;
const token = process.env.LUX_SYNTHETIC_API_TOKEN || "";
const clerkSecret = process.env.LUX_SYNTHETIC_CLERK_SECRET_KEY || "";
const clerkUser = process.env.LUX_SYNTHETIC_CLERK_USER_ID || "";
// Fixed so one leftover can exist at most, and the next pass removes it.
const syntheticOrigin = "https://lux-synthetic-check.example.com";
const syntheticName = "Lux synthetic check";
const publicPaths = ["/", "/pricing", "/privacy", "/terms", "/support"];
const appSections = ["findings", "agents", "runs"];
const pacing = {
  retryMs: 30 * 60_000,
  driftMs: 24 * 60 * 60_000,
  waitingMs: 30 * 60_000,
};
const limits = {
  quick: { passMs: 45_000 },
  full: { passMs: 240_000 },
  usage: { passMs: 90_000 },
  // Tests shorten this limit, because they wait it out on purpose.
  stepMs: Number(process.env.LUX_SYNTHETIC_STEP_MS) || 20_000,
  // Tests shorten this pause, because they fail dozens of steps on purpose.
  retryDelayMs: Number(process.env.LUX_SYNTHETIC_RETRY_DELAY_MS) || 5_000,
  failureDirs: 10,
  historyLines: 2_000,
  minimumFreeBytes: 3 * 1024 ** 3,
};

class CheckError extends Error {}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CheckError(message);
}

async function request(
  path: string,
  init: RequestInit & { bearer?: boolean } = {},
) {
  const { bearer, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (bearer) headers.set("authorization", `Bearer ${token}`);
  headers.set("user-agent", "lux-synthetics");
  const response = await fetch(origin + path, {
    ...rest,
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(limits.stepMs),
  });
  const text = await response.text();
  return { response, text };
}

async function expectJSON(
  path: string,
  init: RequestInit & { bearer?: boolean } = {},
  status = 200,
) {
  const { response, text } = await request(path, init);
  check(
    response.status === status,
    `${init.method || "GET"} ${path} returned ${response.status}, expected ${status}: ${text.slice(0, 300)}`,
  );
  try {
    return JSON.parse(text);
  } catch {
    throw new CheckError(`${path} did not return JSON.`);
  }
}

const api = (path: string, init: RequestInit = {}, status = 200) =>
  expectJSON("/api/v1" + path, { ...init, bearer: true }, status);

const quickSteps: Record<string, (context: Context) => Promise<string | void>> =
  {
    async health() {
      const body = await expectJSON("/api/health");
      check(body.status === "ok", "Health did not report ok.");
    },
    async "public pages"() {
      for (const path of publicPaths) {
        const { response, text } = await request(path);
        // A page may move into the homepage, which is checked above.
        const moved = response.headers.get("location");
        if (response.status === 308 && moved && path !== "/") {
          check(
            new URL(moved, origin).href.split("#")[0] === `${origin}/`,
            `${path} moved to ${moved}.`,
          );
          continue;
        }
        check(response.status === 200, `${path} returned ${response.status}.`);
        check(/<html/i.test(text), `${path} did not return a page.`);
        // The full check reads this instead of downloading the page again.
        if (path === "/")
          await writeFile(
            deploymentFile(),
            JSON.stringify({ id: deploymentIn(text), at: Date.now() }),
          );
      }
    },
  };

const fullSteps: Record<string, (context: Context) => Promise<string | void>> =
  {
    ...quickSteps,
    async "token cannot start runs"() {
      check(token, "Set LUX_SYNTHETIC_API_TOKEN.");
      const tokens: {
        name: string;
        scopes: string[];
        revoked_at: string | null;
        expires_at: string;
      }[] = await api("/tokens");
      const now = Date.now();
      const active = tokens.filter(
        (item) => !item.revoked_at && Date.parse(item.expires_at) > now,
      );
      const risky = active.filter((item) => item.scopes.includes("run"));
      check(
        !risky.length,
        `Revoke run access on this account's tokens: ${risky.map((item) => item.name).join(", ")}.`,
      );
      const soonest = Math.min(
        ...active.map((item) => Date.parse(item.expires_at)),
      );
      const days = Math.floor((soonest - now) / 86_400_000);
      check(days >= 7, `An API token expires in ${days} days. Replace it now.`);
    },
    async "API reads"() {
      const state = await api("/state");
      check(state && typeof state === "object", "State was empty.");
      check(Array.isArray(await api("/projects")), "Projects was not a list.");
      check(Array.isArray(await api("/agents")), "Agents was not a list.");
      const models = await api("/models");
      check(models.models?.length, "No models were listed.");
    },
    async "project create and delete"() {
      const remove = (id: string) =>
        api(`/projects/${id}`, { method: "DELETE" });
      for (const leftover of (await api("/projects")) as {
        id: string;
        origin: string;
      }[])
        if (leftover.origin === syntheticOrigin) await remove(leftover.id);
      const project = await api(
        "/projects",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": `synthetic_${randomUUID()}`,
          },
          body: JSON.stringify({
            name: syntheticName,
            origin: syntheticOrigin,
          }),
        },
        201,
      );
      check(project.id, "The created project had no ID.");
      const read = await api(`/projects/${project.id}`);
      check(read.origin === syntheticOrigin, "The project did not read back.");
      await remove(project.id);
      await api(`/projects/${project.id}`, {}, 404);
    },
    async "MCP tools"() {
      const { Client } =
        await import("@modelcontextprotocol/sdk/client/index.js");
      const { StreamableHTTPClientTransport } =
        await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
      const client = new Client({ name: "lux-synthetics", version: "1" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
      try {
        const { tools } = await client.listTools();
        check(tools.length, "MCP listed no tools.");
        return `${tools.length} tools`;
      } finally {
        await client.close();
      }
    },
    async "signed-in app"(context) {
      if (!clerkSecret || !clerkUser)
        return "skipped: set LUX_SYNTHETIC_CLERK_SECRET_KEY and LUX_SYNTHETIC_CLERK_USER_ID";
      const free = await statfs(home);
      check(
        free.bavail * free.bsize >= limits.minimumFreeBytes,
        "Less than 3 GB is free; the browser check did not start.",
      );
      const ticket = await fetch("https://api.clerk.com/v1/sign_in_tokens", {
        method: "POST",
        headers: {
          authorization: `Bearer ${clerkSecret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ user_id: clerkUser, expires_in_seconds: 120 }),
        signal: AbortSignal.timeout(limits.stepMs),
      });
      check(
        ticket.ok,
        `Clerk did not issue a sign-in token: ${ticket.status}.`,
      );
      const { token: signInToken } = (await ticket.json()) as { token: string };
      const { chromium } = await import("playwright");
      const browser = await chromium.launch();
      const page = await browser.newPage({
        viewport: { width: 1440, height: 960 },
      });
      const problems: string[] = [];
      page.on("pageerror", (error) =>
        problems.push(`Page error: ${error.message}`),
      );
      page.on("response", (response) => {
        if (response.url().startsWith(origin) && response.status() >= 500)
          problems.push(`${response.status()} from ${response.url()}`);
      });
      try {
        const timeout = limits.stepMs * 2;
        await page.goto(
          `${origin}/sign-in?__clerk_ticket=${encodeURIComponent(signInToken)}`,
        );
        await page.waitForURL((url) => !url.pathname.startsWith("/sign-in"), {
          timeout,
        });
        // The page arrives with its state and reads it again only 30 seconds
        // later, so read it here with the browser's session instead of waiting.
        const state = await page.request.get(`${origin}/api/state`, {
          timeout,
        });
        check(
          state.status() === 200,
          `Workspace state returned ${state.status()}.`,
        );
        await page
          .getByRole("link", { name: "Findings", exact: true })
          .first()
          .waitFor({ timeout });
        for (const section of appSections) {
          await page.goto(`${origin}/#${section}`);
          await page.waitForLoadState("networkidle", {
            timeout: limits.stepMs,
          });
        }
        check(!problems.length, problems.slice(0, 5).join("; "));
      } catch (error) {
        await mkdir(context.failureDir, { recursive: true });
        await page
          .screenshot({ path: join(context.failureDir, "page.png") })
          .catch(() => {});
        throw error;
      } finally {
        await browser.close();
      }
    },
  };

const usage = {
  cli: process.env.LUX_SYNTHETIC_VERCEL_CLI || "vercel",
  team: process.env.LUX_SYNTHETIC_VERCEL_TEAM || "",
  store: process.env.LUX_SYNTHETIC_DATABASE_STORE || "",
  // An always-on database at Neon's smallest size uses 6 hours a day.
  hoursPerDay: Number(process.env.LUX_SYNTHETIC_DATABASE_HOURS_PER_DAY || 4),
  staleMs: 24 * 60 * 60_000,
  dayMs: 24 * 60 * 60_000,
  samples: 4 * 8,
};
// Only these fields are read. The answer also lists connection secrets.
const meterSchema = z.object({
  store: z.object({
    usageQuotaExceeded: z.boolean().optional(),
    billingDataV2: z.object({
      usage: z.object({
        timestamp: z.iso.datetime(),
        periodStart: z.iso.datetime(),
        periodEnd: z.iso.datetime(),
        items: z.array(
          z.object({
            name: z.string(),
            units: z.string(),
            periodValue: z.number().nonnegative(),
          }),
        ),
      }),
    }),
  }),
});
const samplesSchema = z.array(
  z.object({ at: z.number(), periodStart: z.number(), hours: z.number() }),
);
type Sample = z.infer<typeof samplesSchema>[number];

async function readMeter() {
  let stdout: string;
  try {
    ({ stdout } = await promisify(execFile)(
      usage.cli,
      [
        "api",
        `/v1/storage/stores/${encodeURIComponent(usage.store)}?teamId=${encodeURIComponent(usage.team)}`,
      ],
      {
        timeout: limits.stepMs,
        maxBuffer: 4 * 1024 ** 2,
        // The CLI is a Node script, and launchd starts jobs with a bare PATH.
        env: {
          ...process.env,
          PATH: [
            dirname(process.execPath),
            "/opt/homebrew/bin",
            process.env.PATH,
          ].join(delimiter),
        },
      },
    ));
  } catch {
    // The CLI's own message can repeat the answer, which holds secrets.
    throw new CheckError(
      "The Vercel CLI could not read database usage. Run `vercel whoami` on this host to check that it is signed in.",
    );
  }
  let answer: unknown = null;
  try {
    answer = JSON.parse(stdout);
  } catch {
    // Reported below with any other unexpected answer.
  }
  const parsed = meterSchema.safeParse(answer);
  const reading = parsed.data?.store.billingDataV2.usage;
  const compute = reading?.items.find(
    (item) => item.name === "Compute" && item.units === "hours",
  );
  check(
    parsed.success && reading && compute,
    "Vercel did not report compute hours for the database.",
  );
  return {
    at: Date.parse(reading.timestamp),
    periodStart: Date.parse(reading.periodStart),
    periodEnd: Date.parse(reading.periodEnd),
    hours: compute.periodValue,
    quotaSpent: parsed.data.store.usageQuotaExceeded === true,
  };
}

// Hours used per day since the newest sample at least a day old. Until one
// exists, the average for this billing period stands in.
function hoursPerDay(samples: Sample[]) {
  const latest = samples.at(-1)!;
  const from = samples.findLastIndex(
    (sample) => latest.at - sample.at >= usage.dayMs,
  );
  let used = latest.hours;
  let since = latest.periodStart;
  if (from >= 0) {
    since = samples[from]!.at;
    used = samples.slice(from + 1).reduce((total, sample, index) => {
      const previous = samples[from + index]!;
      // The meter starts again from zero with each billing period.
      return (
        total +
        (sample.periodStart === previous.periodStart
          ? Math.max(0, sample.hours - previous.hours)
          : sample.hours)
      );
    }, 0);
  }
  const days = Math.max(latest.at - since, 60 * 60_000) / usage.dayMs;
  return Math.round((used / days) * 100) / 100;
}

const usageSteps: Record<string, (context: Context) => Promise<string | void>> =
  {
    async "database compute"(context) {
      if (!usage.store)
        return "skipped: set LUX_SYNTHETIC_DATABASE_STORE to check usage";
      check(
        Number.isFinite(usage.hoursPerDay) && usage.hoursPerDay > 0,
        "LUX_SYNTHETIC_DATABASE_HOURS_PER_DAY is not a positive number.",
      );
      const meter = await readMeter();
      const file = join(home, "usage-history.json");
      let samples: Sample[] = [];
      try {
        samples = samplesSchema.parse(JSON.parse(await readFile(file, "utf8")));
      } catch {
        // No usable history: start again.
      }
      const { at, periodStart, hours } = meter;
      if (!samples.length || at > samples.at(-1)!.at)
        samples.push({ at, periodStart, hours });
      samples = samples.slice(-usage.samples);
      await writeFile(file, JSON.stringify(samples));
      const perDay = hoursPerDay(samples);
      Object.assign(context.facts, {
        computeHoursPerDay: perDay,
        computeBudgetPerDay: usage.hoursPerDay,
        computeHoursPeriod: Math.round(hours * 100) / 100,
        computePeriodStart: new Date(periodStart).toISOString(),
        computePeriodEnd: new Date(meter.periodEnd).toISOString(),
        computeMeteredAt: new Date(at).toISOString(),
      });
      check(
        !meter.quotaSpent,
        "The database's usage quota is spent, so it may refuse connections.",
      );
      check(
        Date.now() - at < usage.staleMs,
        `The database meter has not updated since ${new Date(at).toISOString()}.`,
      );
      check(
        perDay <= usage.hoursPerDay,
        `The database used ${perDay} compute hours a day, over the ${usage.hoursPerDay}-hour budget. Something may be keeping it awake.`,
      );
      return `${perDay} compute hours a day, budget ${usage.hoursPerDay}`;
    },
  };
const stepsFor = { quick: quickSteps, full: fullSteps, usage: usageSteps };

// Nothing after a failed safety check may run: it could write with a token
// that is able to start paid runs.
const gates = new Set(["token cannot start runs"]);

async function attempt(
  name: string,
  step: (context: Context) => Promise<string | void>,
  context: Context,
): Promise<Outcome> {
  const started = Date.now();
  let lastError: unknown;
  // One retry absorbs a single dropped connection without hiding an outage.
  for (let tries = 0; tries < 2; tries++) {
    try {
      const detail = await step(context);
      const skipped =
        typeof detail === "string" && detail.startsWith("skipped");
      return {
        name,
        status: skipped ? "skipped" : "passed",
        ms: Date.now() - started,
        ...(detail ? { detail: detail.replace(/^skipped: /, "") } : {}),
      };
    } catch (error) {
      lastError = error;
      if (tries === 0)
        await new Promise((done) => setTimeout(done, limits.retryDelayMs));
    }
  }
  return {
    name,
    status: "failed",
    ms: Date.now() - started,
    detail: lastError instanceof Error ? lastError.message : String(lastError),
  };
}

// Same contract as the operational log exporter: an Axiom ingest URL for the
// lux-synthetics dataset and an ingest-only token scoped to it.
async function report(event: Record<string, unknown>) {
  const endpoint = process.env.LUX_SYNTHETIC_INGEST_ENDPOINT;
  const ingestToken = process.env.LUX_SYNTHETIC_INGEST_TOKEN;
  if (!endpoint || !ingestToken) return "not configured";
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ingestToken}`,
      },
      body: JSON.stringify([event]),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return `failed with ${response.status}`;
    const result = (await response.json()) as { failed?: number };
    return result.failed ? "rejected" : "sent";
  } catch (error) {
    return `failed: ${error instanceof Error ? error.message : error}`;
  }
}

function event(
  tier: Tier,
  startedAt: string,
  outcomes: Outcome[],
  facts: Context["facts"] = {},
) {
  const failed = outcomes.filter((outcome) => outcome.status === "failed");
  return {
    _time: startedAt,
    tier,
    origin,
    passed: failed.length === 0,
    failed: failed.map((outcome) => outcome.name).join(", "),
    skipped: outcomes
      .filter((outcome) => outcome.status === "skipped")
      .map((outcome) => outcome.name)
      .join(", "),
    reason: failed
      .map((outcome) => `${outcome.name}: ${outcome.detail}`)
      .join("; ")
      .slice(0, 2000),
    durationMs: outcomes.reduce((total, outcome) => total + outcome.ms, 0),
    ...facts,
    outcomes,
  };
}

async function keepRecent(directory: string, count: number) {
  const names = (await readdir(directory).catch(() => [] as string[])).sort();
  for (const name of names.slice(0, Math.max(0, names.length - count)))
    await rm(join(directory, name), { recursive: true, force: true });
}

async function record(result: object) {
  const history = join(home, "history.jsonl");
  await appendFile(history, JSON.stringify(result) + "\n");
  const lines = (await readFile(history, "utf8")).trimEnd().split("\n");
  if (lines.length > limits.historyLines)
    await writeFile(
      history,
      lines.slice(-limits.historyLines).join("\n") + "\n",
    );
}

type Pace = {
  lastRunAt?: string;
  deployment?: string | null;
  passed?: boolean;
  lastEventAt?: string;
};
const paceFile = () => join(home, "full-pace.json");
async function readPace(): Promise<Pace> {
  try {
    const pace = JSON.parse(await readFile(paceFile(), "utf8")) as Pace;
    return pace && typeof pace === "object" ? pace : {};
  } catch {
    return {};
  }
}
// The deployment ID Next.js adds to asset URLs. The page is served from the
// CDN, so reading it does not reach the database. The quick check saves it
// every minute; the full check downloads the page only if that copy is stale.
const deploymentFile = () => join(home, "deployment.json");
const deploymentIn = (html: string) =>
  /[?&]dpl=([\w-]+)/.exec(html)?.[1] ?? null;
async function currentDeployment() {
  try {
    const saved = JSON.parse(await readFile(deploymentFile(), "utf8")) as {
      id: string | null;
      at: number;
    };
    if (Date.now() - saved.at < 5 * 60_000) return saved.id;
  } catch {
    // No usable copy: read the page.
  }
  try {
    const { response, text } = await request("/");
    return response.ok ? deploymentIn(text) : null;
  } catch {
    return null;
  }
}
function fullDue(pace: Pace, deployment: string | null, now: number) {
  const ranAt = Date.parse(pace.lastRunAt || "");
  if (!Number.isFinite(ranAt)) return "first run";
  const since = now - ranAt;
  if (deployment && deployment !== pace.deployment) return "new deployment";
  if (pace.passed === false && since >= pacing.retryMs) return "retry";
  if (since >= pacing.driftMs) return "daily check";
  if (!deployment && since >= pacing.retryMs) return "unknown deployment";
  return null;
}

async function runTier(tier: Tier) {
  if (tier === "full") {
    const pace = await readPace();
    const deployment = await currentDeployment();
    const now = Date.now();
    if (!fullDue(pace, deployment, now)) {
      const lastEvent = Date.parse(pace.lastEventAt || "");
      if (Number.isFinite(lastEvent) && now - lastEvent < pacing.waitingMs)
        return 0;
      const result = {
        ...event(
          tier,
          new Date(now).toISOString(),
          Object.keys(fullSteps).map((name) => ({
            name,
            status: "skipped" as const,
            ms: 0,
            detail: "waiting",
          })),
        ),
        reason: `Waiting: no new deployment since the last full check at ${pace.lastRunAt}.`,
      };
      const reported = await report(result);
      await writeFile(
        paceFile(),
        JSON.stringify({ ...pace, lastEventAt: new Date(now).toISOString() }),
      );
      console.log(`${result.reason}\nAxiom: ${reported}`);
      return 0;
    }
    // Saved as failed first: a pass that times out or crashes is retried.
    const ran: Pace = {
      lastRunAt: new Date(now).toISOString(),
      deployment,
      passed: false,
      lastEventAt: new Date(now).toISOString(),
    };
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeFile(paceFile(), JSON.stringify(ran));
    const code = await runChecks(tier);
    await writeFile(paceFile(), JSON.stringify({ ...ran, passed: code === 0 }));
    return code;
  }
  return runChecks(tier);
}

async function runChecks(tier: Tier) {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const startedAt = new Date().toISOString();
  const failureRoot = join(home, "failures");
  const context: Context = {
    facts: {},
    failureDir: join(failureRoot, `${startedAt.replace(/[:.]/g, "-")}-${tier}`),
  };
  const steps = stepsFor[tier];
  const outcomes: Outcome[] = [];
  const deadline = setTimeout(async () => {
    const detail = `The ${tier} check did not finish within ${limits[tier].passMs / 1000} seconds.`;
    await report(
      event(tier, startedAt, [
        ...outcomes,
        { name: "time limit", status: "failed", ms: 0, detail },
      ]),
    );
    console.error(detail);
    process.exit(1);
  }, limits[tier].passMs);
  for (const [name, step] of Object.entries(steps)) {
    if (outcomes.some((o) => o.status === "failed" && gates.has(o.name))) {
      outcomes.push({
        name,
        status: "skipped",
        ms: 0,
        detail: "a safety check failed",
      });
      continue;
    }
    outcomes.push(await attempt(name, step, context));
  }
  clearTimeout(deadline);
  const failures = outcomes.filter((outcome) => outcome.status === "failed");
  const summary = outcomes
    .map(
      (outcome) =>
        `${outcome.status === "passed" ? "ok" : outcome.status} ${outcome.name}` +
        (outcome.detail ? `: ${outcome.detail}` : ""),
    )
    .join("\n");
  const result = event(tier, startedAt, outcomes, context.facts);
  const reported = await report(result);
  Object.assign(result, { reported });
  await writeFile(
    join(home, `latest-${tier}.json`),
    JSON.stringify(result, null, 2),
  );
  await record(result);
  if (failures.length) {
    await mkdir(context.failureDir, { recursive: true });
    await writeFile(
      join(context.failureDir, "result.json"),
      JSON.stringify(result, null, 2),
    );
  }
  await keepRecent(failureRoot, limits.failureDirs);
  console.log(`${summary}\nAxiom: ${reported}`);
  return failures.length ? 1 : 0;
}

const labels = {
  quick: "dev.luxagent.synthetics.quick",
  full: "dev.luxagent.synthetics.full",
  usage: "dev.luxagent.synthetics.usage",
};
const intervals = { quick: 60, full: 60, usage: 6 * 3600 };
const agentsDir = join(homedir(), "Library", "LaunchAgents");
const plistPath = (tier: Tier) => join(agentsDir, `${labels[tier]}.plist`);
const escapeXML = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function plist(tier: Tier) {
  const script = fileURLToPath(import.meta.url);
  const args = [
    process.execPath,
    `--env-file-if-exists=${join(home, "env")}`,
    script,
    tier,
  ];
  // launchd never starts a second copy of a label while one is running.
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${labels[tier]}</string>
  <key>ProgramArguments</key>
  <array>${args.map((arg) => `<string>${escapeXML(arg)}</string>`).join("")}</array>
  <key>WorkingDirectory</key><string>${escapeXML(resolve(dirname(script), ".."))}</string>
  <key>StartInterval</key><integer>${intervals[tier]}</integer>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>/dev/null</string>
</dict>
</plist>
`;
}

function launchctl(...args: string[]) {
  try {
    execFileSync("launchctl", args, { stdio: "ignore" });
  } catch {
    // bootout fails when the job is not loaded; that is the desired state.
  }
}

async function install() {
  check(process.platform === "darwin", "Install uses launchd on macOS.");
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(agentsDir, { recursive: true });
  const domain = `gui/${process.getuid!()}`;
  for (const tier of tiers) {
    launchctl("bootout", `${domain}/${labels[tier]}`);
    await writeFile(plistPath(tier), plist(tier));
    execFileSync("launchctl", ["bootstrap", domain, plistPath(tier)]);
  }
  console.log(
    `${tiers.map((tier) => `Loaded ${labels[tier]} every ${intervals[tier]}s.`).join("\n")}\nSettings: ${join(home, "env")}`,
  );
}

async function uninstall() {
  const domain = `gui/${process.getuid!()}`;
  for (const tier of tiers) {
    launchctl("bootout", `${domain}/${labels[tier]}`);
    await rm(plistPath(tier), { force: true });
  }
  console.log("Removed every synthetic check schedule.");
}

async function status() {
  for (const tier of tiers) {
    const latest = await readFile(
      join(home, `latest-${tier}.json`),
      "utf8",
    ).catch(() => null);
    console.log(latest ?? `No ${tier} result yet.`);
  }
}

const command = process.argv[2];
const tier = tiers.find((name) => name === command);
if (tier) process.exitCode = await runTier(tier);
else if (command === "install") await install();
else if (command === "uninstall") await uninstall();
else if (command === "status") await status();
else {
  console.error(
    "Usage: node scripts/synthetics.ts quick|full|usage|install|uninstall|status",
  );
  process.exitCode = 2;
}
