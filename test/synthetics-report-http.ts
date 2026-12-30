import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

// Run the real synthetic check script against a local app and Axiom ingest
// endpoint, and prove what reaches Axiom when the app is healthy, when it
// fails, and when the account could start paid runs.
//
// The full check signs in and writes, which wakes the production database for
// about six minutes. It runs every minute but checks only when something may
// have changed. Ways that pacing could fail, each covered below:
// - a new deployment waits too long for its full check
// - a failing full check is not retried
// - weeks without a deployment leave drift unchecked
// - an unreadable deployment ID stops full checks
// - the monitor sees no full result for 40 minutes and alerts falsely
// - a waiting result reads as a passed check
// - most minutes send an event and flood Axiom and the history file
// - a missing or damaged state file blocks the next check
//
// The signed-in check opens the workspace in a browser. Ways it could be wrong,
// each covered below:
// - it waits for the app's own refresh, 30 seconds after the page loads, so a
//   busy host runs out of time on a healthy app
// - sign-in is refused and the public homepage reads as the workspace
// - the workspace cannot read its data and the check passes
// - the page stays blank while its data reads fine, and the check passes
//
// The usage check reads the compute hours Neon has metered, through the Vercel
// CLI signed in on this host. Ways it could fail, each covered below:
// - use climbs and nothing reports it until the quota is spent
// - one day of high use hides inside a long, quiet billing period
// - a new billing period resets the meter and reads as negative or zero use
// - the meter stops updating and old figures keep passing
// - the CLI is signed out, or its answer changes shape, and the check passes
// - a damaged history file blocks the check
// - the answer's connection secrets reach Axiom or this host's files
// - a host without these settings reports a false failure
const run = promisify(execFile);
let healthStatus = 200;
let pricingMovedTo = "";
let tokenScopes = ["read", "write", "cleanup"];
let deployment: string | null = "dpl_first";
let apiCalls = 0;
let homeReads = 0;
// How the signed-in page behaves.
let signIn: "works" | "refused" = "works";
let workspace: "renders" | "blank" = "renders";
let stateStatus = 200;
type Event = {
  tier: string;
  passed: boolean;
  failed: string;
  skipped: string;
  reason: string;
  computeHoursPerDay?: number;
  computeHoursPeriod?: number;
  computeBudgetPerDay?: number;
  outcomes: { name: string; status: string; ms: number; detail?: string }[];
};
const events: Event[] = [];
let authorization = "";
const server = createServer((req, res) => {
  const path = new URL(req.url!, "http://fixture").pathname;
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    if (path === "/v1/ingest/lux-synthetics") {
      authorization = req.headers.authorization || "";
      events.push(...(JSON.parse(body) as Event[]));
      return res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ ingested: 1, failed: 0 }));
    }
    if (path === "/api/health")
      return res
        .writeHead(healthStatus, { "content-type": "application/json" })
        .end(JSON.stringify({ status: healthStatus === 200 ? "ok" : "down" }));
    if (path.startsWith("/api/v1")) apiCalls++;
    if (path === "/") homeReads++;
    if (path === "/pricing" && pricingMovedTo)
      return res.writeHead(308, { location: pricingMovedTo }).end();
    const signedIn = req.headers.cookie?.includes("fixture_session=1");
    if (path === "/sign-in")
      return res.writeHead(200, { "content-type": "text/html" }).end(
        `<!doctype html><script>setTimeout(() => {
          ${signIn === "works" ? 'document.cookie = "fixture_session=1; path=/";' : ""}
          location.href = "/";
        }, 200)</script>`,
      );
    if (path === "/api/state")
      return res
        .writeHead(signedIn ? stateStatus : 401, {
          "content-type": "application/json",
        })
        .end("{}");
    // Like the real app, the workspace arrives with its data and does not ask
    // for it again while the check is watching.
    if (path === "/" && signedIn)
      return res
        .writeHead(200, { "content-type": "text/html" })
        .end(
          `<!doctype html>${workspace === "renders" ? '<a href="/findings">Findings</a>' : ""}`,
        );
    if (path === "/api/v1/tokens")
      return res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify([
          {
            name: "Synthetic checks",
            scopes: tokenScopes,
            revoked_at: null,
            expires_at: new Date(Date.now() + 90 * 86_400_000).toISOString(),
          },
        ]),
      );
    if (["/", "/pricing", "/privacy", "/terms", "/support"].includes(path))
      return res
        .writeHead(200, { "content-type": "text/html" })
        .end(
          `<!doctype html><html><body>Lux${deployment ? `<script src="/_next/static/chunks/a.js?dpl=${deployment}"></script>` : ""}</body></html>`,
        );
    res.writeHead(404).end();
  });
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert(address && typeof address === "object");
const origin = `http://127.0.0.1:${address.port}`;

async function check(
  tier: "quick" | "full" | "usage",
  reuse?: string,
  extra: Record<string, string> = {},
) {
  const dir = reuse || (await mkdtemp(join(tmpdir(), "lux-synthetics-")));
  const env = {
    ...process.env,
    LUX_SYNTHETIC_DIR: dir,
    LUX_SYNTHETIC_ORIGIN: origin,
    LUX_SYNTHETIC_API_TOKEN: "lux_fixture_token",
    LUX_SYNTHETIC_INGEST_ENDPOINT: `${origin}/v1/ingest/lux-synthetics`,
    LUX_SYNTHETIC_INGEST_TOKEN: "xaat-fixture",
    LUX_SYNTHETIC_CLERK_SECRET_KEY: "",
    LUX_SYNTHETIC_DATABASE_STORE: "",
    LUX_SYNTHETIC_RETRY_DELAY_MS: "10",
    ...extra,
  };
  const exit = await run(process.execPath, ["scripts/synthetics.ts", tier], {
    env,
  }).then(
    () => 0,
    (error: { code: number }) => error.code,
  );
  const latest = JSON.parse(
    await readFile(join(dir, `latest-${tier}.json`), "utf8").catch(
      () => "null",
    ),
  );
  return { exit, latest, dir };
}

const receipts = [];

events.length = 0;
const healthy = await check("quick");
assert.equal(healthy.exit, 0);
assert.equal(authorization, "Bearer xaat-fixture");
assert.equal(events.length, 1);
assert.equal(events[0]!.tier, "quick");
assert.equal(events[0]!.passed, true);
assert.equal(healthy.latest.reported, "sent");
receipts.push({ case: "healthy quick check", events: [...events] });

// A page that moved into the homepage is fine. Anywhere else is a failure.
pricingMovedTo = "/#pricing";
assert.equal((await check("quick")).exit, 0);
pricingMovedTo = "/sign-in";
assert.equal((await check("quick")).exit, 1);
pricingMovedTo = "";

events.length = 0;
healthStatus = 500;
const down = await check("quick");
assert.equal(down.exit, 1);
assert.equal(events.length, 1);
assert.equal(events[0]!.passed, false);
assert.equal(events[0]!.failed, "health");
assert.match(events[0]!.reason, /^health: GET \/api\/health returned 500/);
const [failureDir] = await readdir(join(down.dir, "failures"));
const saved = JSON.parse(
  await readFile(
    join(down.dir, "failures", failureDir!, "result.json"),
    "utf8",
  ),
);
assert.equal(saved.passed, false);
receipts.push({ case: "health returns 500", events: [...events] });
healthStatus = 200;

events.length = 0;
tokenScopes = ["read", "write", "run", "cleanup"];
const risky = await check("full");
assert.equal(risky.exit, 1);
assert.equal(events.length, 1);
assert.equal(events[0]!.failed, "token cannot start runs");
assert.match(
  events[0]!.reason,
  /Revoke run access on this account's tokens: Synthetic checks\./,
);
assert.equal(
  events[0]!.skipped,
  "API reads, project create and delete, MCP tools, signed-in app",
);
receipts.push({ case: "account token can start runs", events: [...events] });

// Pacing. Each case reuses one state directory, like the Mac mini does.
const paceFile = (dir: string) => join(dir, "full-pace.json");
async function age(
  dir: string,
  field: "lastRunAt" | "lastEventAt",
  minutes: number,
) {
  const pace = JSON.parse(await readFile(paceFile(dir), "utf8"));
  pace[field] = new Date(Date.now() - minutes * 60_000).toISOString();
  await writeFile(paceFile(dir), JSON.stringify(pace));
}
async function paced(
  name: string,
  dir: string,
  expected: "ran" | "waited" | "silent",
) {
  // On the Mac mini the quick check also runs every minute.
  await check("quick", dir);
  events.length = 0;
  apiCalls = 0;
  homeReads = 0;
  const result = await check("full", dir);
  const outcome =
    events.length === 0
      ? "silent"
      : events[0]!.reason.startsWith("Waiting:")
        ? "waited"
        : "ran";
  // Waiting reads the cached page only, never the API.
  if (outcome === "waited") assert.equal(apiCalls, 0, name);
  assert.equal(outcome, expected, name);
  assert(events.length <= 1, name);
  receipts.push({ case: name, outcome, apiCalls, events: [...events] });
  return result;
}
tokenScopes = ["read", "write", "cleanup"];
deployment = "dpl_first";
const pace = await mkdtemp(join(tmpdir(), "lux-synthetics-"));
await paced("the first full pass runs", pace, "ran");
await paced(
  "the next minute on the same deployment sends nothing",
  pace,
  "silent",
);
await age(pace, "lastEventAt", 31);
const waited = await paced(
  "after 30 quiet minutes a waiting result keeps the monitor fed",
  pace,
  "waited",
);
assert.equal(waited.exit, 0);
assert.equal(events[0]!.passed, true);
assert.match(
  events[0]!.reason,
  /^Waiting: no new deployment since the last full check at /,
);
await paced("a waiting result is not repeated the next minute", pace, "silent");
deployment = "dpl_second";
await paced("a new deployment is checked at once", pace, "ran");
await age(pace, "lastRunAt", 24 * 60 + 1);
await paced("a day without a deployment runs a drift check", pace, "ran");

tokenScopes = ["read", "write", "run", "cleanup"];
deployment = "dpl_third";
await paced("a failing full check reports its failure", pace, "ran");
tokenScopes = ["read", "write", "cleanup"];
await paced("a failed check is not retried the next minute", pace, "silent");
await age(pace, "lastRunAt", 31);
await paced("a failed check is retried after 30 minutes", pace, "ran");

deployment = null;
await paced(
  "an unreadable deployment ID waits for the 30-minute pace",
  pace,
  "silent",
);
await age(pace, "lastRunAt", 31);
await paced(
  "an unreadable deployment ID still runs every 30 minutes",
  pace,
  "ran",
);

// The quick check already downloads the homepage every minute. The full check uses
// its copy of the deployment ID instead of downloading the page again.
deployment = "dpl_fifth";
await paced(
  "a deployment seen by the quick check is checked at once",
  pace,
  "ran",
);
await paced("a quiet minute downloads nothing", pace, "silent");
assert.equal(homeReads, 0);

deployment = "dpl_fourth";
await writeFile(paceFile(pace), "{damaged");
await paced("a damaged state file runs the full check", pace, "ran");

// The signed-in check, in a real browser. Clerk's API is the only stand-in: it
// answers inside the check's own process.
const clerk = join(
  await mkdtemp(join(tmpdir(), "lux-synthetics-")),
  "clerk.mjs",
);
await writeFile(
  clerk,
  `const real = globalThis.fetch;
globalThis.fetch = (input, init) =>
  String(input) === "https://api.clerk.com/v1/sign_in_tokens"
    ? Promise.resolve(Response.json({ token: "fixture_ticket" }))
    : real(input, init);
`,
);
async function signedIn(name: string) {
  events.length = 0;
  await check("full", undefined, {
    NODE_OPTIONS: `--import=${pathToFileURL(clerk).href}`,
    LUX_SYNTHETIC_CLERK_SECRET_KEY: "fixture_secret",
    LUX_SYNTHETIC_CLERK_USER_ID: "user_fixture",
    LUX_SYNTHETIC_STEP_MS: "3000",
  });
  const outcome = events[0]!.outcomes.find(
    (item) => item.name === "signed-in app",
  )!;
  receipts.push({ case: name, outcome });
  return outcome;
}
deployment = "dpl_first";
const loaded = await signedIn("a loaded workspace passes without a refresh");
assert.equal(loaded.status, "passed", loaded.detail);
signIn = "refused";
const refusedSignIn = await signedIn("a refused sign-in fails");
assert.equal(refusedSignIn.status, "failed");
assert.match(refusedSignIn.detail!, /Workspace state returned 401/);
signIn = "works";
stateStatus = 500;
const unread = await signedIn("a workspace that cannot read its data fails");
assert.equal(unread.status, "failed");
assert.match(unread.detail!, /Workspace state returned 500/);
stateStatus = 200;
workspace = "blank";
const blank = await signedIn("a blank workspace fails");
assert.equal(blank.status, "failed");
assert.match(blank.detail!, /Findings/);

// Usage. A stand-in for the Vercel CLI prints the answer saved beside it.
const usage = await mkdtemp(join(tmpdir(), "lux-synthetics-"));
const answer = join(usage, "answer.json");
const cli = join(usage, "vercel");
await writeFile(
  cli,
  `#!/bin/sh\necho "$@" > "${usage}/args"\ncat "${answer}"\n`,
);
await chmod(cli, 0o755);
const settings = {
  LUX_SYNTHETIC_VERCEL_CLI: cli,
  LUX_SYNTHETIC_VERCEL_TEAM: "team_fixture",
  LUX_SYNTHETIC_DATABASE_STORE: "store_fixture",
  LUX_SYNTHETIC_DATABASE_HOURS_PER_DAY: "4",
};
const HOUR = 3_600_000;
const clock = Date.now();
const at = (hoursAgo: number) =>
  new Date(clock - hoursAgo * HOUR).toISOString();
async function metered(
  name: string,
  reading: { ago: number; started: number; hours: number; exceeded?: boolean },
) {
  await writeFile(
    answer,
    JSON.stringify({
      store: {
        usageQuotaExceeded: reading.exceeded ?? false,
        secrets: [{ name: "DATABASE_URL", value: "fixture-private-value" }],
        billingDataV2: {
          usage: {
            timestamp: at(reading.ago),
            periodStart: at(reading.started),
            periodEnd: at(reading.started - 720),
            items: [
              { name: "Storage", units: "GB", periodValue: 99 },
              { name: "Compute", units: "hours", periodValue: reading.hours },
            ],
          },
        },
      },
    }),
  );
  return usageCheck(name);
}
async function usageCheck(name: string, extra: Record<string, string> = {}) {
  events.length = 0;
  const result = await check("usage", usage, { ...settings, ...extra });
  assert.equal(events.length, 1, name);
  assert.equal(events[0]!.tier, "usage", name);
  receipts.push({ case: name, events: [...events] });
  return { ...result, event: events[0]! };
}

const first = await metered("with no history, the period's average is used", {
  ago: 23,
  started: 71,
  hours: 4,
});
assert.equal(first.exit, 0);
assert.equal(first.event.computeHoursPerDay, 2);
assert.equal(first.event.computeHoursPeriod, 4);
assert.equal(first.event.computeBudgetPerDay, 4);
assert.equal(
  (await readFile(join(usage, "args"), "utf8")).trim(),
  "api /v1/storage/stores/store_fixture?teamId=team_fixture",
);

// Moves saved readings back in time, as hours passing on the Mac mini would.
const historyFile = join(usage, "usage-history.json");
async function ageHistory(hours: number) {
  const samples = JSON.parse(await readFile(historyFile, "utf8")) as {
    at: number;
  }[];
  for (const sample of samples) sample.at -= hours * HOUR;
  await writeFile(historyFile, JSON.stringify(samples));
}
await ageHistory(2);
const quiet = await metered("a quiet day passes", {
  ago: 1,
  started: 71,
  hours: 5,
});
assert.equal(quiet.exit, 0);
assert.equal(quiet.event.computeHoursPerDay, 1);

await ageHistory(24);
const busy = await metered("a busy day fails even in a quiet period", {
  ago: 1,
  started: 71,
  hours: 11,
});
assert.equal(busy.exit, 1);
assert.equal(busy.event.computeHoursPerDay, 6);
assert.match(
  busy.event.reason,
  /6 compute hours a day, over the 4-hour budget/,
);

const reset = await metered("a new billing period counts from its reset", {
  ago: 0,
  started: 0.5,
  hours: 0.5,
});
// 6 hours before the reset and 0.5 after it, over the last 25 hours.
assert.equal(reset.exit, 1);
assert.equal(reset.event.computeHoursPerDay, 6.24);

await writeFile(historyFile, "{damaged");
const exceeded = await metered("a spent quota fails at any pace", {
  ago: 0,
  started: 48,
  hours: 2,
  exceeded: true,
});
assert.equal(exceeded.exit, 1);
assert.equal(exceeded.event.computeHoursPerDay, 1);
assert.match(exceeded.event.reason, /usage quota is spent/);

await writeFile(historyFile, "{damaged");
const recovered = await metered("a damaged history starts again", {
  ago: 0,
  started: 48,
  hours: 2,
});
assert.equal(recovered.exit, 0);

await writeFile(historyFile, "[]");
const stale = await metered("a meter that stopped updating fails", {
  ago: 30,
  started: 48,
  hours: 1,
});
assert.equal(stale.exit, 1);
assert.match(stale.event.reason, /has not updated/);

await writeFile(answer, JSON.stringify({ error: { code: "forbidden" } }));
const refused = await usageCheck("a refused request fails");
assert.equal(refused.exit, 1);
assert.match(refused.event.reason, /did not report compute hours/);
const missing = await usageCheck("a missing CLI fails", {
  LUX_SYNTHETIC_VERCEL_CLI: join(usage, "absent"),
});
assert.equal(missing.exit, 1);
assert.match(missing.event.reason, /Vercel CLI/);
const unset = await usageCheck("a host without these settings skips", {
  LUX_SYNTHETIC_DATABASE_STORE: "",
});
assert.equal(unset.exit, 0);
assert.equal(unset.event.skipped, "database compute");
assert(!JSON.stringify(receipts).includes("fixture-private-value"));
for (const name of await readdir(usage))
  if (name !== "answer.json" && name !== "failures")
    assert(
      !(await readFile(join(usage, name), "utf8")).includes(
        "fixture-private-value",
      ),
      name,
    );

server.close();
await mkdir("test-results", { recursive: true });
await writeFile(
  "test-results/synthetics-report.json",
  JSON.stringify(
    {
      command: "node test/synthetics-report-http.ts",
      expected:
        "Each pass sends one Axiom event. A failure names the failed step and reason. A run-capable token fails the full check before any write. The full check runs for a new deployment, a failure after 30 minutes, a day without a check, or an unreadable deployment after 30 minutes; otherwise it sends one waiting result every 30 minutes and nothing in between. The signed-in check passes once the workspace shows and its data reads, and fails when sign-in is refused, the data cannot be read, or the page is blank. The usage check fails when metered compute runs over its daily budget, the quota is spent, or the meter cannot be read.",
      receipts,
    },
    null,
    2,
  ),
);
console.log("Synthetic report checks passed.");
