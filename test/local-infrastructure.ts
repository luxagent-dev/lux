import { caseValues } from "../scripts/test-cases.mjs";
import { workerCases } from "../scripts/ci-partitions.mjs";
import { checkedSourceSha } from "../scripts/checked-source.mjs";
import {
  enqueueHistorical,
  historicalWorker,
  withoutHostedLimits,
} from "./historical-worker.ts";
import { runLimits } from "../src/run-limits.ts";
import "./offline-openai.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import {
  S3Client,
  HeadObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { PostgresStore, database } from "../src/postgres.ts";
import { AgentsAPI } from "../src/provider.ts";
import type { PendingAction, ToolResult } from "../src/provider.ts";
import { Podman, podman } from "../src/podman.ts";
import { dispatch } from "../src/dispatch.ts";
import {
  enqueue as nativeEnqueue,
  command,
  continueRun,
} from "../src/hosted-runs.ts";
import { workerAPI } from "../src/worker-api.ts";
import { failure, hostedAPI } from "../src/hosted-api.ts";
import { seal, digest, unseal } from "../src/secrets.ts";
import {
  MODEL,
  agentSchema,
  projectSchema,
  redact,
  secretVariants,
} from "../src/domain.ts";
import { createTarget } from "./target.ts";
import { saveLogin } from "../src/login-credentials.ts";
import { until } from "../scripts/local.ts";
import { migrate } from "../scripts/migrate.ts";
import { changeAllowance } from "../src/account-allowances.ts";
import { seedRunState } from "./run-fixture.ts";
import { startScheduled } from "./scheduled-start.ts";

// These waits check that a worker acts, not how fast. On a busy CI machine,
// starting one can take almost 30 seconds. Each wait ends as soon as the worker is ready.
const WORKER_WAIT = 90000;
const WORKER_FINISH = 300000;
const WORKER_MINUTES = 6;

assert.equal(process.env.LUX_RUNTIME, "local");
process.env.LUX_MONTHLY_CENTS = "2000";
assert.match(
  new URL(process.env.LUX_TEST_DATABASE_URL!).pathname,
  /^\/lux_test_/,
);
const admin = new Pool({ connectionString: process.env.LUX_TEST_DATABASE_URL });
const schema = `parity_${randomUUID().replaceAll("-", "")}`;
await admin.query(`CREATE SCHEMA ${schema}`);
const isolatedURL = new URL(process.env.LUX_TEST_DATABASE_URL!);
isolatedURL.searchParams.set("options", `-c search_path=${schema}`);
process.env.DATABASE_URL = isolatedURL.toString();
// Authentication is tested by hosted-browser.ts. This harness injects only the model and owner.
for (const key of [
  "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
  "CLERK_SECRET_KEY",
  "CLERK_WEBHOOK_SIGNING_SECRET",
])
  process.env[key] = "local-test";
const pool = database();
await migrate(pool);
const owner = `clerk:user_local_${randomUUID().replaceAll("-", "")}`,
  store = new PostgresStore(owner);
const workers = new Podman();
// Legacy allocations still need compatible cleanup. The final report case
// separately exercises explicit local execution through public admission.
async function enqueue(...args: Parameters<typeof nativeEnqueue>) {
  const run = await enqueueHistorical(...args);
  assert.equal(run.execution, "openai_hosted");
  assert.equal(
    (await store.query("SELECT 1 FROM lux_jobs WHERE run_id=$1", [run.id]))
      .rowCount,
    0,
  );
  return historicalWorker(store, run);
}
async function launchHistorical(
  run: Awaited<ReturnType<typeof nativeEnqueue>>,
  host = workers,
) {
  const job = (
    await store.query("SELECT * FROM lux_jobs WHERE run_id=$1", [run.id])
  ).rows[0];
  const expiresAt = Date.now() + (runLimits(run).minutes + 10) * 60000;
  await store.query(
    "UPDATE lux_jobs SET state='launching',started_at=now(),expires_at=$2 WHERE run_id=$1",
    [run.id, new Date(expiresAt)],
  );
  const machine = await host.create(
    run.id,
    job.attempt_id,
    unseal(job.token_box, run.id),
    expiresAt,
  );
  await store.query(
    "UPDATE lux_jobs SET state='active',machine_id=$2 WHERE run_id=$1",
    [run.id, machine.id],
  );
  return machine;
}
const testLogin = {
  username: "container-test@example.test",
  password: 'container-"<&-password',
};
function assertPrivate(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of secretVariants(Object.values(testLogin)))
    assert(!text.includes(secret), "Saved login appeared in public output.");
}
const target = await createTarget(0, testLogin);
const targetOrigin = target.origin;
const sessions = new Map<
  string,
  { runId: string; step: number; verify: boolean; status: string }
>();
const errors: string[] = [];
class ScriptedAPI extends AgentsAPI {
  override async create(
    _instructions: string,
    _tools: Parameters<AgentsAPI["create"]>[1],
    _input: string,
    runId: string,
    _attempt?: string,
    model = MODEL,
  ) {
    assertPrivate(_instructions);
    assertPrivate(_input);
    const id = `session-${randomUUID()}`;
    const savedRun = await store.get("run", runId);
    assert.equal(
      model,
      savedRun.model,
      "The worker must request the saved model.",
    );
    if (savedRun.continuation && savedRun.phase === "explore")
      assert.match(_input, /Continue the saved test/);
    sessions.set(id, {
      runId,
      step: savedRun.continuation && savedRun.phase === "explore" ? 2 : 0,
      verify: (await store.get("run", runId)).phase === "verify",
      status: "running",
    });
    return this.retrieve(id);
  }
  override async retrieve(id: string) {
    const session = sessions.get(id)!;
    const run = await store.get("run", session.runId);
    if (run.phase === "verify" && !session.verify) {
      session.verify = true;
      session.step = 0;
    }
    const evidence = await store.forRun("evidence", run.id);
    const observed = evidence.find(
      (e) =>
        e.kind === "http" &&
        new URL(String(e.observation.url)).pathname === "/api/login" &&
        e.phase === (session.verify ? "verify" : "explore"),
    );
    const pageEvidence = evidence.find(
      (e) => e.kind === "browser_network" && e.phase === "explore",
    );
    const correctEvidence = evidence.find(
      (e) =>
        e.kind === "http" &&
        String(e.observation.url).endsWith("/api/correct/login"),
    );
    const resourceEvidence = evidence.find(
      (e) =>
        e.kind === "http" &&
        String(e.observation.url).endsWith("/api/accounts"),
    );
    const loginEvidence = evidence.find(
      (e) =>
        e.kind === "http" &&
        String(e.observation.url).endsWith("/api/test-login"),
    );
    const sessionEvidence = evidence.find(
      (e) =>
        e.kind === "http" && String(e.observation.url).endsWith("/api/session"),
    );
    const sequence: [string, unknown][] = session.verify
      ? [
          [
            "http_request",
            {
              url: "/api/login",
              method: "POST",
              body: "{}",
              identity: "verifier",
            },
          ],
          [
            "known_findings",
            { surface: "/api/login", query: "Invalid login returns success" },
          ],
          [
            "verdict",
            {
              decision: "confirmed",
              knownFindingsRevision: run.findingReview?.revision,
              explanation: "A separate request returned 200 instead of 401.",
              actual: "The separate request returned HTTP 200.",
              steps: "Send invalid credentials from a separate identity.",
              evidenceIds: [observed?.id],
            },
          ],
        ]
      : [
          ["browser", { action: "navigate", url: "/login" }],
          ["browser", { action: "screenshot" }],
          [
            "http_request",
            {
              identity: "saved-login",
              url: "/api/test-login",
              method: "POST",
              body: JSON.stringify({
                username: "{{login:username}}",
                password: "{{login:password}}",
              }),
            },
          ],
          [
            "http_request",
            { identity: "saved-login", url: "/api/session", method: "GET" },
          ],
          [
            "coverage",
            {
              key: "saved-login",
              description: "Saved login accepts the test account",
              status: "passed",
              evidenceIds: [loginEvidence?.id],
            },
          ],
          [
            "coverage",
            {
              key: "saved-session",
              description: "The saved login session persists",
              status: "passed",
              evidenceIds: [sessionEvidence?.id],
            },
          ],
          [
            "coverage",
            {
              key: "page",
              description: "Login page",
              status: "passed",
              evidenceIds: [pageEvidence?.id],
            },
          ],
          [
            "http_request",
            { url: "/api/correct/login", method: "POST", body: "{}" },
          ],
          [
            "coverage",
            {
              key: "correct",
              description: "Expected rejection",
              status: "passed",
              evidenceIds: [correctEvidence?.id],
            },
          ],
          [
            "http_request",
            {
              url: "/api/accounts",
              method: "POST",
              body: JSON.stringify({ id: "parity-account" }),
              cleanup: {
                label: "Test account",
                method: "DELETE",
                url: "/api/accounts/parity-account",
                verifyUrl: "/api/accounts/parity-account",
                absentStatus: 404,
              },
            },
          ],
          [
            "coverage",
            {
              key: "resource",
              description: "Disposable account",
              status: "passed",
              evidenceIds: [resourceEvidence?.id],
            },
          ],
          ["http_request", { url: "/api/login", method: "POST", body: "{}" }],
          [
            "coverage",
            {
              key: "login",
              description: "Invalid login",
              status: "planned",
              evidenceIds: [observed?.id],
            },
          ],
          [
            "candidate",
            {
              title: "Invalid login returns success",
              severity: "high",
              surface: "/api/login",
              expected: "Invalid credentials must return HTTP 401.",
              basis: "Invalid credentials must return HTTP 401.",
              actual: "HTTP 200",
              steps: "Send invalid credentials.",
              evidenceIds: [observed?.id],
              assertion: { field: "status", operator: "equals", value: 401 },
            },
          ],
        ];
    if (run.snapshot.agent.name === "Report recovery" && !session.verify) {
      const page = evidence.find((e) => e.kind === "browser");
      // Failure cases: background traffic hides the page, summaries return all
      // controls, copied IDs fail, or a requested record loads unrelated data.
      // Use real browser traffic through the container, worker API and storage.
      if (session.step === 1)
        await until(
          async () =>
            (await store.forRun("evidence", run.id, false)).filter(
              (e) => e.kind === "browser_network",
            ).length >= 75,
          30000,
          "The background page requests were not saved.",
        );
      sequence.splice(
        0,
        sequence.length,
        ["browser", { action: "navigate", url: "/noisy-login" }],
        [
          "coverage",
          {
            key: "copied-source",
            description: "Read the login page",
            status: "passed",
            evidenceIds: [page?.trace?.source.slice("evidence:".length)],
          },
        ],
        [
          "coverage",
          {
            key: "invalid-source",
            description: "Retry an invalid reference",
            status: "passed",
            evidenceIds: [randomUUID()],
          },
        ],
        ["inspect_run", {}],
        ["inspect_run", { evidenceIds: [page?.id] }],
        [
          "report_finding",
          {
            title: "Invalid source test report",
            severity: "high",
            surface: "login",
            expected: "The login rejects invalid input",
            basis: "The fixture requires HTTP 401 for invalid credentials",
            assertion: { field: "status", operator: "equals", value: 401 },
            actual: "The page permits the test operation",
            steps: "Open the login page and test invalid input",
            evidenceIds: [randomUUID()],
          },
        ],
        ["browser", { action: "inspect" }],
        ["http_request", { url: "/api/login", method: "POST", body: "{}" }],
        [
          "coverage",
          {
            key: "invalid-login",
            description: "Reject invalid credentials",
            status: "planned",
            evidenceIds: [observed?.id],
          },
        ],
        [
          "report_finding",
          {
            title: "Invalid credentials return success",
            severity: "high",
            surface: "/api/login",
            expected: "Invalid credentials must return HTTP 401",
            basis: "The fixture login contract requires HTTP 401",
            actual: "HTTP 200",
            steps: "Send invalid credentials",
            evidenceIds: [observed?.id],
            assertion: { field: "status", operator: "equals", value: 401 },
          },
        ],
      );
    }
    const step = sequence[session.step];
    return {
      id,
      agent: { model: run.model || MODEL },
      status: session.status,
      required_actions:
        session.status === "running" && step
          ? [
              {
                type: "function_call",
                call_id: `${id}-${session.verify ? "verify" : "explore"}-${session.step}`,
                turn_id: `turn-${id}`,
                name: step[0],
                arguments: step[1],
              },
            ]
          : [],
      usage: {
        input_tokens: 100 * (session.step + 1),
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 50 * (session.step + 1),
        output_tokens_details: { reasoning_tokens: 0 },
      },
      metadata: { lux_run: session.runId },
    } as unknown as Awaited<ReturnType<AgentsAPI["retrieve"]>>;
  }
  override async result(
    id: string,
    _action: PendingAction,
    result: ToolResult,
  ) {
    assertPrivate(result);
    const run = await store.get("run", sessions.get(id)!.runId);
    const input = _action.arguments as { key?: string; title?: string };
    if (
      run.snapshot.agent.name === "Report recovery" &&
      _action.name === "inspect_run"
    ) {
      assert(result.success);
      const output = JSON.parse(result.output) as {
        evidence: {
          id: string;
          kind: string;
          createdAt: string;
          observation: { body?: string; controls?: unknown[] };
        }[];
      };
      const page = (await store.forRun("evidence", run.id)).find(
        (e) => e.kind === "browser",
      )!;
      assert(
        output.evidence.some((e) => e.id === page.id),
        "Network records must not hide the saved page.",
      );
      assert(output.evidence.every((e) => typeof e.createdAt === "string"));
      if (!("evidenceIds" in (_action.arguments as object))) {
        assert(output.evidence.length <= 40);
        assert(
          output.evidence.filter((e) => e.kind === "browser_network").length <=
            10,
        );
        assert(
          output.evidence.every((e) => e.observation.controls === undefined),
        );
        assert(JSON.stringify(output).length < 20000);
      } else {
        assert.deepEqual(
          output.evidence.map((e) => e.id),
          [page.id],
        );
        assert.match(output.evidence[0]!.observation.body!, /Sign in/);
        assert(output.evidence[0]!.observation.controls!.length > 0);
      }
    }
    if (
      run.snapshot.agent.name === "Report recovery" &&
      (input.key === "invalid-source" ||
        input.title === "Invalid source test report")
    ) {
      assert(!result.success);
      assert.match(result.error, /inspect_run/);
      const savedPage = (await store.forRun("evidence", run.id)).find(
        (e) => e.kind === "browser",
      )!;
      assert(
        result.error.includes(savedPage.id),
        "The rejected reference must return a usable saved ID.",
      );
      assert(
        result.error.length < 4000,
        "Repair information must stay bounded.",
      );
      assert.equal(run.state, "running");
      sessions.get(id)!.step++;
      return;
    }
    if (!result.success) errors.push(result.error);
    assert(result.success, JSON.stringify(result));
    sessions.get(id)!.step++;
  }
  override async latestTurn(_id: string) {
    return null as Awaited<ReturnType<AgentsAPI["latestTurn"]>>;
  }
  override async cancel(id: string) {
    sessions.get(id)!.status = "idle";
  }
  override async message(id: string, _message: string) {
    sessions.get(id)!.status = "running";
  }
}
const api = new ScriptedAPI("test-not-a-key");
let heldRun = "";
let releaseBootstrap: (() => void) | undefined;
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  if (
    req.url === "/api/worker/bootstrap" &&
    JSON.parse(Buffer.concat(chunks).toString()).runId === heldRun
  )
    await new Promise<void>((done) => {
      releaseBootstrap = done;
    });
  const request = new Request(`${process.env.APP_ORIGIN}${req.url}`, {
    method: req.method,
    headers: req.headers as Record<string, string>,
    ...(req.method !== "GET" ? { body: Buffer.concat(chunks) } : {}),
  });
  let response: Response;
  try {
    response = req.url?.startsWith("/api/worker/")
      ? await workerAPI(request, req.url.split("/").at(-1)!, api)
      : await hostedAPI(
          request,
          req.headers["x-test-owner"] === "other" ? "other" : owner,
        );
  } catch (error) {
    errors.push(
      redact(
        `${req.url}: ${error instanceof Error ? error.message : "Request failed"}`,
        Object.values(testLogin),
      ),
    );
    response = failure(error);
  }
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(await response.text());
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const address = server.address();
assert(address && typeof address !== "string");
process.env.APP_ORIGIN = `http://localhost:${address.port}`;
process.env.LUX_WORKER_ORIGIN = `http://host.containers.internal:${address.port}`;
const s3 = new S3Client({
  region: process.env.AWS_REGION,
  forcePathStyle: true,
});
try {
  await changeAllowance(store, "local-test", {
    concurrentRuns: 2,
    monthlyCents: 2000,
    reason: "Verify the 24-hour worker expiry.",
    applyToUserLimits: true,
  });
  await pool.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
    [owner, seal("sk-local-test-only", `${owner}:openai`)],
  );
  const project = await store.insert(
    "project",
    projectSchema.parse({
      name: "Local container target",
      origin: targetOrigin,
      allowLocal: true,
      notes: "Invalid credentials must return HTTP 401.",
    }),
  );
  const agent = await store.insert(
    "agent",
    agentSchema.parse({
      mode: "first",
      maxFindings: 1,
      name: "Login",
      projectId: project.id,
      task: "Invalid credentials must return HTTP 401.",
      maxMinutes: 1440,
      maxActions: 30,
      rules: [
        { path: "/api/test-login", methods: ["POST"], effect: "session" },
        { path: "/api/session", methods: ["GET"] },
        { path: "/api/login", methods: ["POST"], effect: "session" },
        { path: "/login", methods: ["GET"] },
        { path: "/api/correct/login", methods: ["POST"], effect: "session" },
        { path: "/api/accounts", methods: ["POST"], effect: "resource" },
        {
          path: "/api/accounts/parity-account",
          methods: ["DELETE", "GET"],
          purpose: "support",
          effect: "resource",
        },
      ],
    }),
  );
  await saveLogin(store, project.id, testLogin);
  const selected = new Set(caseValues("scenario", workerCases));
  if (selected.has("pause")) {
    const run = await enqueue(store, agent.id);
    await store.update("agent", agent.id, { maxMinutes: WORKER_MINUTES });
    await assert.rejects(
      () => enqueue(store, agent.id),
      /overlap|unfinished|active/i,
    );
    heldRun = run.id;
    await launchHistorical(run);
    const machine = (await workers.list()).find(
      (m) => m.config.metadata?.lux_run === run.id,
    )!;
    assert(machine, "The historical fixture must use a real Podman worker.");
    const inspect = JSON.parse(await podman(["inspect", machine.id]))[0];
    const env = inspect.Config.Env as string[];
    const workerExpiresAt = Number(
      env.find((value) => value.startsWith("LUX_EXPIRES_AT="))!.split("=")[1],
    );
    assert(run.deadline >= Date.now() + 1439 * 60000);
    assert(
      workerExpiresAt >= Date.now() + 1449 * 60000,
      "A 24-hour run must not receive an earlier worker expiry.",
    );
    assert(
      !env.some((value) =>
        /^(OPENAI_API_KEY|DATABASE_URL|AWS_SECRET_ACCESS_KEY)=/.test(value),
      ),
    );
    assert.equal(inspect.Config.User, "node");
    assert.equal(inspect.HostConfig.RestartPolicy.Name, "no");
    assert.equal(inspect.Mounts.length, 0);
    await assert.rejects(
      () =>
        workers.destroy(
          machine,
          randomUUID(),
          machine.config.metadata!.lux_attempt!,
        ),
      /ownership/,
    );
    await until(
      async () => Boolean(releaseBootstrap),
      WORKER_WAIT,
      "Worker did not bootstrap.",
    );
    await command(store, run.id, "pause");
    releaseBootstrap!();
    heldRun = "";
    await until(
      async () => (await store.get("run", run.id)).state === "paused",
      WORKER_WAIT,
      "Worker did not pause.",
    );
    const pausedActions = (await store.get("run", run.id)).actions;
    const pausedTime = (await store.get("run", run.id)).remainingMs!;
    assert(
      pausedTime > 1430 * 60000,
      "The real worker must accept a paused 24-hour allocation.",
    );
    await new Promise((done) => setTimeout(done, 2500));
    assert.equal((await store.get("run", run.id)).actions, pausedActions);
    await command(store, run.id, "resume");
    await until(
      async () => {
        assert.deepEqual(errors, []);
        const current = await store.get("run", run.id);
        if (current.state === "blocked") throw new Error(current.error);
        return current.state === "completed";
      },
      WORKER_FINISH,
      "Worker did not complete the verified finding.",
    );
    const findings = await store.forRun("finding", run.id);
    assert.equal(findings.filter((f) => f.status === "confirmed").length, 1);
    assert.equal(
      [...sessions.values()].filter((session) => session.runId === run.id)
        .length,
      1,
      "Reproduction must continue in the same provider session.",
    );
    assert.equal(
      (await store.forRun("coverage", run.id)).find(
        (row) => row.key === "login",
      )!.status,
      "bug",
    );
    assert.equal(
      (await store.forRun("coverage", run.id)).find(
        (row) => row.key === "correct",
      )!.status,
      "passed",
    );
    assert(
      (await store.forRun("resource", run.id)).every(
        (resource) => resource.state === "complete",
      ),
    );
    assert.equal(
      (await fetch(`${target.origin}/api/accounts/parity-account`)).status,
      404,
    );
    const evidence = await store.forRun("evidence", run.id);
    assert.equal(
      evidence.find((e) =>
        String(e.observation.url).endsWith("/api/test-login"),
      )?.observation.status,
      200,
    );
    assert.equal(
      evidence.find((e) => String(e.observation.url).endsWith("/api/session"))
        ?.observation.status,
      200,
    );
    assertPrivate(evidence);
    assertPrivate(await store.forRun("event", run.id));
    assert(
      evidence.some((e) => e.kind === "browser" && e.observation.screenshot),
    );
    const explore = evidence.find(
      (e) => e.phase === "explore" && e.kind === "http",
    )!;
    const verify = evidence.find(
      (e) => e.phase === "verify" && e.kind === "http",
    )!;
    assert.notEqual(explore.contextId, verify.contextId);
    const key = `evidence/${digest(owner)}/${run.id}/${explore.id}.json`;
    const head = await s3.send(
      new HeadObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }),
    );
    assert.equal(head.ServerSideEncryption, "AES256");
    assert.equal(
      (
        await fetch(
          `${process.env.AWS_ENDPOINT_URL_S3}/${process.env.S3_BUCKET}/${key}`,
        )
      ).status,
      403,
    );
    const download = await fetch(
      `${process.env.APP_ORIGIN}/api/runs/${run.id}/export`,
    );
    assert.equal(download.status, 200);
    const exported = await download.json();
    assert.equal(exported.findings[0].status, "confirmed");
    assertPrivate(exported);
    assert.equal(
      (
        await fetch(`${process.env.APP_ORIGIN}/api/runs/${run.id}/export`, {
          headers: { "x-test-owner": "other" },
        })
      ).status,
      404,
    );
    // Another suite or the local scheduler may hold the shared dispatcher lock.
    // A skipped pass does not prove cleanup; require the actual resource to vanish.
    const cleanupDeadline = Date.now() + 30000;
    do {
      await dispatch(workers, api, false);
      const retired =
        (
          await pool.query("SELECT state FROM lux_jobs WHERE run_id=$1", [
            run.id,
          ])
        ).rows[0]?.state === "retired";
      if (!(await workers.get(machine.id)) && retired) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    } while (Date.now() < cleanupDeadline);
    assert.equal(await workers.get(machine.id), null);
    assert.equal(
      (await pool.query("SELECT state FROM lux_jobs WHERE run_id=$1", [run.id]))
        .rows[0].state,
      "retired",
    );
    await writeFile(
      "/tmp/lux-worker-24-hours.json",
      JSON.stringify(
        {
          command: "bun run test:local",
          maxMinutes: run.snapshot.agent.maxMinutes,
          deadline: run.deadline,
          workerExpiresAt,
          pausedRemainingMs: pausedTime,
          workerImage: process.env.LUX_WORKER_IMAGE,
          verifiedFinding: findings.some(
            (finding) => finding.status === "confirmed",
          ),
          workersRemoved: true,
        },
        null,
        2,
      ),
    );
  }
  await store.update("agent", agent.id, { maxMinutes: WORKER_MINUTES });
  if (selected.has("continuation")) {
    const continuationProject = await store.insert(
      "project",
      projectSchema.parse({ ...project, name: "Continuation target" }),
    );
    await saveLogin(store, continuationProject.id, testLogin);
    const continuationAgent = await store.insert(
      "agent",
      agentSchema.parse({
        ...agent,
        name: "Continue after cleanup",
        maxMinutes: WORKER_MINUTES,
        projectId: continuationProject.id,
        maxActions: 5,
      }),
    );
    const continuedRun = await enqueue(store, continuationAgent.id);
    await launchHistorical(continuedRun);
    const oldWorker = (await workers.list()).find(
      (m) => m.config.metadata?.lux_run === continuedRun.id,
    )!;
    await until(
      async () =>
        (await store.forRun("evidence", continuedRun.id)).some(
          (e) => e.observation.screenshot,
        ),
      WORKER_FINISH,
      "Initial worker did not save browser evidence.",
    );
    await command(store, continuedRun.id, "stop");
    await until(
      async () => (await store.get("run", continuedRun.id)).state === "stopped",
      WORKER_WAIT,
      "Initial continuation worker did not stop.",
    );
    await dispatch(workers, api, false);
    assert.equal(await workers.get(oldWorker.id), null);
    const continuationErrors = errors.length;
    const priorEvidence = await store.forRun("evidence", continuedRun.id);
    const priorActions = (await store.get("run", continuedRun.id)).actions;
    await seedRunState(store, continuedRun.id, "blocked");
    await store.update("run", continuedRun.id, {
      error: "Worker provider.retrieve failed (HTTP 502).",
    });
    assert.equal((await store.get("run", continuedRun.id)).state, "blocked");
    await store.query("INSERT INTO lux_rpc VALUES($1,$2,'started',NULL)", [
      continuedRun.id,
      randomUUID(),
    ]);
    await continueRun(store, continuedRun.id, {
      requestId: randomUUID(),
      expectedContinuation: 0,
      additionalActions: 20,
      additionalMinutes: WORKER_MINUTES,
    });
    const nativeContinuation = await store.get("run", continuedRun.id);
    assert.equal(nativeContinuation.execution, "openai_hosted");
    assert.equal(
      (
        await store.query("SELECT state FROM lux_jobs WHERE run_id=$1", [
          continuedRun.id,
        ])
      ).rows[0].state,
      "retired",
    );
    const historicalContinuation = await historicalWorker(
      store,
      nativeContinuation,
      true,
    );
    await launchHistorical(historicalContinuation);
    const newWorker = (await workers.list()).find(
      (m) => m.config.metadata?.lux_run === continuedRun.id,
    )!;
    assert.notEqual(newWorker.id, oldWorker.id);
    await until(
      async () => {
        assert.deepEqual(
          errors
            .slice(continuationErrors)
            .filter(
              (error) =>
                error !==
                "/api/worker/heartbeat: Worker authorization expired or invalid.",
            ),
          [],
        );
        const r = await store.get("run", continuedRun.id);
        if (r.state === "blocked") throw new Error(r.error);
        return r.state === "completed";
      },
      WORKER_FINISH,
      "Continuation did not complete.",
    ).catch(async (error) => {
      const current = await store.get("run", continuedRun.id);
      const job = await pool.query(
        "SELECT state,machine_id,error FROM lux_jobs WHERE run_id=$1",
        [continuedRun.id],
      );
      console.error("Continuation state", {
        state: current.state,
        phase: current.phase,
        actions: current.actions,
        error: current.error,
        job: job.rows,
        events: (await store.forRun("event", continuedRun.id))
          .slice(-12)
          .map((event) => event.message),
      });
      throw error;
    });
    const afterContinuation = await store.get("run", continuedRun.id);
    assert(afterContinuation.actions > 5);
    await writeFile(
      "/tmp/lux-lost-read-continuation.json",
      JSON.stringify({
        passed: true,
        runId: continuedRun.id,
        sameRun: true,
        priorActions,
        actions: afterContinuation.actions,
        state: afterContinuation.state,
        lostReadRecovered: true,
        workerImage: process.env.LUX_WORKER_IMAGE,
      }) + "\n",
    );
    assert(afterContinuation.actions <= priorActions + 20);
    for (const e of priorEvidence)
      assert.deepEqual(await store.get("evidence", e.id), e);
    assert(
      (await store.forRun("finding", continuedRun.id)).some(
        (f) => f.status === "confirmed",
      ),
    );
    const continuedEvidence = await store.forRun("evidence", continuedRun.id);
    assert.equal(
      continuedEvidence.filter(
        (e) => e.kind === "browser" && e.action.action === "navigate",
      ).length,
      1,
      "Continuation must not repeat completed browser navigation.",
    );
    assert(
      continuedEvidence.some(
        (e) =>
          !priorEvidence.some((p) => p.id === e.id) &&
          !priorEvidence.some((p) => p.contextId === e.contextId),
      ),
      "New worker must create fresh identities.",
    );
    await dispatch(workers, api, false);
    assert.equal(await workers.get(newWorker.id), null);
  }
  if (selected.has("lifecycle")) {
    const stopped = await enqueue(store, agent.id);
    await launchHistorical(stopped);
    await command(store, stopped.id, "stop");
    await until(
      async () => (await store.get("run", stopped.id)).state === "stopped",
      WORKER_WAIT,
      "Worker did not stop.",
    );
    await dispatch(workers, api, false);
    assert.equal((await workers.list()).length, 0);
    // Schedules and uncertain creation use the same durable admission and reconciliation path.
    await store.update("agent", agent.id, {
      intervalMinutes: 15,
      lastRunAt: 1,
      nextRunAt: Date.now() - 1000,
    });
    const beforeSchedule = (await store.list("run")).length;
    await dispatch(workers, api, false);
    assert.equal(
      (await store.list("run")).length,
      beforeSchedule,
      "Shutdown must not admit scheduled work.",
    );
    class LostCreate extends Podman {
      override async create(
        ...args: Parameters<Podman["create"]>
      ): Promise<never> {
        await super.create(...args);
        throw new Error("Simulated lost creation response.");
      }
    }
    await withoutHostedLimits(store, agent.id, () =>
      startScheduled(store, agent.id),
    );
    const scheduled = (await store.list("run"))[0]!;
    assert.equal(scheduled.execution, "openai_hosted");
    assert.equal((await store.list("run")).length, beforeSchedule + 1);
    assert.equal(
      (await workers.list()).length,
      0,
      "Schedules must not allocate workers.",
    );
    // Recover and drain an already-created worker after its creation reply was lost.
    heldRun = scheduled.id;
    const previousBootstrap = releaseBootstrap;
    const historicalSchedule = await historicalWorker(store, scheduled);
    await assert.rejects(
      launchHistorical(historicalSchedule, new LostCreate()),
      /lost creation response/,
    );
    await until(
      async () =>
        Boolean(releaseBootstrap && releaseBootstrap !== previousBootstrap),
      WORKER_WAIT,
      "Lost-reply fixture did not bootstrap.",
    );
    await dispatch(workers, api, false);
    assert.equal(
      (await workers.list()).length,
      1,
      "Reconciliation must not launch a replacement.",
    );
    assert(
      (
        await pool.query("SELECT machine_id FROM lux_jobs WHERE run_id=$1", [
          scheduled.id,
        ])
      ).rows[0].machine_id,
    );
    releaseBootstrap!();
    heldRun = "";
    await command(store, scheduled.id, "stop");
    await until(
      async () => (await store.get("run", scheduled.id)).state === "stopped",
      WORKER_WAIT,
      "Scheduled run did not stop.",
    );
    await dispatch(workers, api, false);
    assert.equal((await workers.list()).length, 0);
    // A worker with a hung bootstrap must still expire; no model or app timer can extend its allocation.
    heldRun = randomUUID();
    const expired = await workers.create(
      heldRun,
      randomUUID(),
      "invalid-test-token",
      Date.now() + 2000,
    );
    await until(
      async () => (await workers.get(expired.id))?.state === "stopped",
      15000,
      "Worker expiry did not stop compute.",
    );
    releaseBootstrap?.();
    await workers.destroy(
      expired,
      expired.config.metadata!.lux_run!,
      expired.config.metadata!.lux_attempt!,
    );
    assert.equal((await workers.list()).length, 0);
    heldRun = "";
  }
  if (selected.has("report")) {
    const reportAgent = await store.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        maxFindings: 1,
        projectId: project.id,
        name: "Report recovery",
        execution: "local_worker",
        model: "gpt-6-luna",
        task: "Try the login and independently verify a defect",
        maxMinutes: WORKER_MINUTES,
        maxCostCents: 100,
        stopOnFinding: true,
      }),
    );
    const reportRun = await nativeEnqueue(store, reportAgent.id);
    assert.equal(reportRun.execution, "local_worker");
    assert.equal(reportRun.model, "gpt-6-luna");
    await store.update("agent", agent.id, { intervalMinutes: 0 });
    await dispatch(workers, api);
    await until(
      async () => {
        const current = await store.get("run", reportRun.id);
        if (current.state === "blocked") throw new Error(current.error);
        return current.state === "completed";
      },
      WORKER_FINISH,
      "The report recovery worker did not finish.",
    );
    const reportFindings = await store.forRun("finding", reportRun.id);
    assert.equal(reportFindings.length, 1);
    assert.equal(reportFindings[0]!.status, "confirmed");
    assert(reportFindings[0]!.assertion);
    const savedCoverage = await store.forRun("coverage", reportRun.id);
    assert.equal(savedCoverage.length, 2);
    const pageEvidence = (await store.forRun("evidence", reportRun.id)).find(
      (e) => e.kind === "browser",
    )!;
    assert(
      savedCoverage.some((row) => row.evidenceIds.includes(pageEvidence.id)),
    );
    const reportEvents = await store.forRun("event", reportRun.id);
    assert(
      reportEvents.some(
        (event) =>
          event.message.startsWith("Finding proposal rejected:") &&
          event.details?.evidenceIds.length === 0,
      ),
    );
    assert(
      reportEvents.some(
        (e) =>
          e.message.startsWith("Test plan update failed:") &&
          e.details?.evidenceIds.length === 0,
      ),
    );
    await dispatch(workers, api, false);
    assert.equal((await workers.list()).length, 0);
    await mkdir("test-results/execution-parity", { recursive: true });
    await writeFile(
      "test-results/execution-parity/podman-receipt.json",
      JSON.stringify(
        {
          passed: true,
          execution: reportRun.execution,
          model: reportRun.model,
          compute: "real Podman",
          provider: "synthetic",
          status: "completed",
          findingStatus: reportFindings[0]!.status,
          workersRemoved: true,
        },
        null,
        2,
      ),
    );
    await writeFile(
      "/tmp/lux-report-worker-recovery.json",
      JSON.stringify({
        passed: true,
        runId: reportRun.id,
        workerImage: process.env.LUX_WORKER_IMAGE,
        status: "completed",
        findingStatus: "confirmed",
        badReferenceRecovered: true,
        sourceAliasResolved: true,
        coverageAliasResolved: true,
        failedCoverageRecovered: true,
        backgroundRequests: 75,
        pageRetainedAfterNetworkTraffic: true,
        compactInspection: true,
        selectedEvidenceLoaded: true,
        coverageRequired: true,
        workersRemoved: true,
      }) + "\n",
    );
  }
  await mkdir("test-results", { recursive: true });
  await writeFile(
    "test-results/worker-cases.json",
    JSON.stringify(
      {
        passed: true,
        sourceSha: checkedSourceSha(),
        cases: [...selected],
        workerImage: process.env.LUX_WORKER_IMAGE,
        workersRemoved: (await workers.list()).length === 0,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(
    "Local infrastructure passed: real browser worker, pause/resume/stop, independent verification, negative control, target cleanup, schedules, uncertain creation recovery, encrypted private evidence, export isolation, worker expiry, and confirmed container removal.",
  );
} finally {
  console.log(
    "Local run states:",
    (await store.list("run")).map(({ state, error }) => ({
      state,
      error: redact(error, Object.values(testLogin)),
    })),
    errors,
  );
  releaseBootstrap?.();
  for (const machine of await workers.list())
    await workers.destroy(
      machine,
      machine.config.metadata!.lux_run!,
      machine.config.metadata!.lux_attempt!,
    );
  for (const run of await store.list("run"))
    for (const evidence of await store.forRun("evidence", run.id))
      await s3.send(
        new DeleteObjectCommand({
          Bucket: process.env.S3_BUCKET,
          Key: `evidence/${digest(owner)}/${run.id}/${evidence.id}.json`,
        }),
      );
  await pool.query("DELETE FROM lux_jobs WHERE owner=$1", [owner]);
  for (const table of [
    "lux_sessions",
    "lux_commands",
    "lux_records",
    "lux_openai_keys",
    "lux_usage",
    "lux_limits",
  ])
    await pool.query(`DELETE FROM ${table} WHERE owner=$1`, [owner]);
  s3.destroy();
  await new Promise<void>((done) => server.close(() => done()));
  await target.close();
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
}
