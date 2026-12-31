// Failure cases: cancellation returns before an operation settles; stop repeats
// an uncertain write; pause destroys
// identity; a failed release skips later releases; restart resumes blindly;
// terminal state is resurrected; failure reporting leaks credentials; the hard
// allocation bound disappears. Isolated checks exercise races and failed releases
// that a successful worker process cannot demonstrate reliably.
// Fixture lifetimes begin after module loading so expiry reaches a running
// worker under CPU contention. Already-expired production allocations must
// still be rejected before any RPC or worker-start event.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { executionTask, executionSignal } from "../src/execution-scope.ts";
import { workerLifecycle } from "../src/worker-lifecycle.ts";
import { Runner } from "../src/runner.ts";
import {
  remoteConnection,
  remoteStore,
  RemoteAgentsAPI,
} from "../src/remote.ts";
import { agentSchema, projectSchema, MODEL } from "../src/domain.ts";
import type { Run } from "../src/domain.ts";

test("interruption aborts native I/O and waits for its bookkeeping", async () => {
  const events: string[] = [];
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const task = yield* executionTask(async () => {
          const signal = executionSignal()!;
          events.push("started");
          await new Promise<void>((resolve) => {
            signal.addEventListener(
              "abort",
              () => {
                events.push("aborted");
                setTimeout(resolve, 20);
              },
              { once: true },
            );
            ready();
          });
          events.push("settled");
        }).pipe(Effect.forkScoped);
        yield* Effect.promise(() => started);
        yield* Fiber.interrupt(task);
        events.push("released");
      }),
    ),
  );
  assert.deepEqual(events, ["started", "aborted", "settled", "released"]);
  assert.equal(executionSignal(), undefined);
});

function initialRun(state: Run["state"] = "queued"): Run {
  const project = {
    ...projectSchema.parse({
      name: "Worker fixture",
      origin: "https://target.example.test",
    }),
    id: "project",
    createdAt: new Date().toISOString(),
  };
  const agent = {
    ...agentSchema.parse({
      name: "Worker fixture",
      projectId: project.id,
      task: "Inspect the target",
      mode: "first",
    }),
    id: "agent",
    createdAt: new Date().toISOString(),
  };
  return {
    id: "00000000-0000-4000-8000-000000000001",
    createdAt: new Date().toISOString(),
    agentId: agent.id,
    snapshot: { project, agent },
    model: MODEL,
    execution: "local_worker",
    state,
    phase: "explore",
    actions: 0,
    deadline: Date.now() + 60000,
    cleanPasses: 0,
    discoveryVersion: 0,
    verifierSessionIds: [],
    completionRequested: true,
  };
}

// Separate HTTP servers and child processes permit two scenarios at a time.
// Keep both the suite deadline and every per-process watchdog unchanged.
const lifecycleLimits = { timeout: 60000, concurrency: 2 };
test("real worker lifecycle over HTTP", lifecycleLimits, async (t) => {
  const receipts: unknown[] = [];
  const checks: Promise<void>[] = [];
  for (const scenario of [
    "complete",
    "terminal",
    "terminal-handle",
    "restart",
    "stop-create",
    "stop-read",
    "stop-write",
    "deadline",
    "pause",
    "heartbeat-failure",
    "hard-expiry",
    "expired-allocation",
    "shutdown-bootstrap",
  ] as const) {
    const check = t.test(scenario, { timeout: 10000 }, async (context) => {
      let run = initialRun(
        scenario === "restart"
          ? "running"
          : ["terminal", "terminal-handle"].includes(scenario)
            ? "completed"
            : "queued",
      );
      if (!["complete", "terminal"].includes(scenario))
        delete run.completionRequested;
      const calls: { operation: string; method: string; args: unknown[] }[] =
        [];
      const pending: (() => void)[] = [];
      let child: ReturnType<typeof spawn> | undefined;
      let providerAborted = false;
      let providerClosed: ReturnType<typeof once> | undefined;
      let killed = false;
      let output = "";
      const server = createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        if (req.url === "/target") {
          calls.push({ operation: "target", method: req.method!, args: [] });
          run = { ...run, state: "stopping" };
          providerClosed = once(res, "close", { signal: context.signal });
          res.on("close", () => {
            providerAborted = true;
          });
          pending.push(() => res.end("{}"));
          return;
        }
        const input = JSON.parse(body) as { method: string; args: unknown[] };
        const operation = req.url!.split("/").at(-1)!;
        calls.push({ operation, ...input });
        const respond = (value: unknown) =>
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ value }));
        if (operation === "bootstrap") {
          if (scenario === "deadline") run.deadline = Date.now() + 1800;
          if (scenario === "shutdown-bootstrap") {
            child!.kill("SIGTERM");
            return;
          }
          if (scenario === "hard-expiry") return;
          return respond({
            run,
            credentials: {},
            login: {
              username: "fixture-user",
              password: "private-provider-secret",
            },
          });
        }
        if (operation === "failure") return respond(null);
        if (operation === "heartbeat") {
          if (scenario === "heartbeat-failure")
            return res
              .writeHead(503)
              .end(JSON.stringify({ error: "private-provider-secret" }));
          return respond(null);
        }
        if (
          operation === "provider" &&
          ["create", "retrieve"].includes(input.method)
        ) {
          if (scenario === "stop-write")
            return respond({
              id: "session",
              agent: { model: MODEL },
              status: "running",
              required_actions: [
                {
                  type: "function_call",
                  call_id: "write",
                  turn_id: "turn",
                  name: "http_request",
                  arguments: {
                    url: run.snapshot.project.origin + "/target",
                    method: "POST",
                    identity: "test",
                    body: "{}",
                  },
                },
              ],
            });
          if (scenario === "pause") {
            const status = run.state === "pausing" ? "idle" : "running";
            if (run.state === "running") run = { ...run, state: "pausing" };
            return respond({
              id: "session",
              agent: { model: MODEL },
              status,
              required_actions: [],
            });
          }
          providerAborted = false;
          providerClosed = once(res, "close", { signal: context.signal });
          res.on("close", () => {
            providerAborted = true;
          });
          pending.push(() =>
            respond({
              id: "session",
              agent: { model: MODEL },
              status: "running",
              required_actions: [],
            }),
          );
          // SIGTERM drains an unknown create; stop during an ordinary read
          // exercises persisted control from all customer surfaces.
          if (scenario === "stop-create") child!.kill("SIGTERM");
          else if (scenario !== "deadline") {
            run = { ...run, state: "stopping" };
          }
          return;
        }
        if (operation === "provider")
          return respond(input.method === "findAttempt" ? null : {});
        const [kind, id, changes] = input.args;
        if (input.method === "get") {
          if (
            ["stop-read", "stop-write", "deadline", "pause"].includes(
              scenario,
            ) &&
            run.state === "queued"
          )
            run = { ...run, state: "running", sessionId: "session" };
          if (
            ["restart", "pause"].includes(scenario) &&
            run.state === "paused" &&
            !killed
          ) {
            killed = true;
            setTimeout(() => child!.kill("SIGTERM"), 20);
          }
          return respond(run);
        }
        if (input.method === "update") {
          assert.equal(kind, "run");
          assert.equal(id, run.id);
          run = { ...run, ...(changes as Partial<Run>) };
          return respond(run);
        }
        if (["forRun", "list"].includes(input.method)) return respond([]);
        if (input.method === "insert")
          return respond({
            ...(input.args[1] as object),
            id: "fixture-record",
          });
        if (input.method === "knownFindings")
          return respond({ findings: [], total: 0 });
        if (input.method === "event") return respond({ id: "event" });
        return respond(null);
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      if (scenario === "stop-write") {
        run.snapshot.project.origin = origin;
        run.snapshot.project.allowLocal = true;
        run.snapshot.agent.requireCleanup = false;
        run.snapshot.agent.rules = [
          {
            path: "/*",
            methods: ["GET", "POST"],
            effect: "resource",
            purpose: "test",
          },
        ];
      }
      const workerArgs =
        scenario === "expired-allocation"
          ? ["src/worker.ts"]
          : scenario === "terminal-handle"
            ? [
                "--import",
                "data:text/javascript,setInterval(()=>{},1000)",
                "test/worker-process-fixture.ts",
              ]
            : ["test/worker-process-fixture.ts"];
      child = spawn(process.execPath, workerArgs, {
        env: {
          ...process.env,
          LUX_TEST_TRANSPORT: "1",
          LUX_RUN_ID: run.id,
          APP_ORIGIN: origin,
          LUX_RUN_TOKEN: "fixture-token",
          LUX_EXPIRES_AT: String(Date.now() - 1),
          LUX_TEST_WORKER_LIFETIME_MS: String(
            scenario === "hard-expiry"
              ? 1200
              : scenario === "terminal-handle"
                ? 3000
                : 180000,
          ),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout!.on("data", (data) => {
        output += data;
      });
      child.stderr!.on("data", (data) => {
        output += data;
      });
      const watchdog = setTimeout(() => child.kill("SIGKILL"), 9000);
      try {
        const [code, signal] = await once(child, "exit");
        assert.equal(signal, null, output);
        if (
          ["stop-create", "stop-read", "stop-write", "deadline"].includes(
            scenario,
          )
        ) {
          assert(providerClosed, "The fixture observed the provider request");
          await providerClosed;
        }
        const failed = [
          "stop-create",
          "heartbeat-failure",
          "hard-expiry",
          "expired-allocation",
          "terminal-handle",
          "shutdown-bootstrap",
        ].includes(scenario);
        assert.equal(
          code,
          failed ? 1 : 0,
          output + JSON.stringify({ error: run.error, calls }),
        );
        assert.doesNotMatch(output, /private-provider-secret|fixture-token/);
        if (scenario === "expired-allocation") {
          assert.match(output, /Worker allocation expired/);
          assert.doesNotMatch(output, /Worker started/);
          assert.equal(calls.length, 0);
          receipts.push({ scenario, code, calls: [] });
          return;
        }
        assert.match(output, /Worker started/);
        if (scenario === "hard-expiry")
          assert(
            calls.some((call) => call.operation === "bootstrap"),
            "Expiry must interrupt a live bootstrap request.",
          );
        if (scenario !== "hard-expiry") assert.match(output, /Worker stopped/);
        if (scenario === "complete") assert.equal(run.state, "completed");
        if (scenario === "terminal")
          assert.equal(
            calls.filter((call) => call.method === "update").length,
            0,
          );
        if (scenario === "terminal-handle")
          assert.equal(run.state, "completed");
        if (scenario === "restart") {
          assert(
            calls.some(
              (call) =>
                call.method === "update" &&
                (call.args[2] as Run).state === "pausing",
            ),
          );
          assert.equal(run.state, "stopped");
        }
        if (scenario === "stop-read" || scenario === "deadline") {
          assert.equal(providerAborted, true);
          assert.equal(run.state, "stopped");
        }
        if (scenario === "stop-write") {
          assert.equal(providerAborted, true);
          assert.equal(run.uncertainWrite, true);
          assert.equal(run.state, "stopped");
          assert.equal(
            calls.filter((call) => call.operation === "target").length,
            1,
          );
        }
        if (scenario === "pause") {
          assert.equal(providerAborted, false);
          assert.equal(run.state, "stopped");
          assert(
            calls.some(
              (call) =>
                call.method === "update" &&
                (call.args[2] as Run).state === "paused",
            ),
          );
        }
        if (scenario === "stop-create") {
          assert.equal(providerAborted, true);
          assert.equal(run.sessionCreating, true);
          assert.equal(run.state, "blocked");
          assert.equal(
            calls.filter(
              (call) =>
                call.operation === "provider" && call.method === "create",
            ).length,
            1,
          );
        }
        if (scenario === "heartbeat-failure") {
          assert.deepEqual(
            calls.find((call) => call.operation === "failure")?.args,
            ["heartbeat"],
          );
          const failure = output
            .split("\n")
            .filter((line) => line.startsWith("{"))
            .map((line) => JSON.parse(line))
            .find((event) => event.level === "error");
          assert.match(failure.error.stack, /src\/worker-transport\.ts/);
          assert.match(failure.error.message, /heartbeat\.get/);
        }
        receipts.push({
          scenario,
          code,
          state: run.state,
          providerAborted,
          uncertainWrite: Boolean(run.uncertainWrite),
          calls: calls.map(({ operation, method }) => `${operation}.${method}`),
          passed: true,
        });
      } finally {
        clearTimeout(watchdog);
        child.kill("SIGKILL");
        for (const finish of pending) finish();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
    checks.push(check);
  }
  await Promise.all(checks);
  await mkdir("test-results/queue", { recursive: true });
  await writeFile(
    "test-results/queue/effect-worker.json",
    JSON.stringify(
      {
        command: "node --test test/worker-lifecycle.test.ts",
        environment: "Node 24, local HTTP fixtures, no paid services",
        receipts,
      },
      null,
      2,
    ) + "\n",
  );
});

test("failed resource release still attempts every remaining release", async () => {
  process.env.LUX_TEST_TRANSPORT = "1";
  const run = initialRun("completed");
  const rpc = remoteConnection("http://127.0.0.1:1", run.id, "fixture");
  const runner = new Runner(remoteStore(rpc), new RemoteAgentsAPI(rpc));
  const released: string[] = [];
  runner.executor.close = async () => {
    released.push("executor");
    throw new Error("private-cleanup-secret");
  };
  runner.closeRepair = async () => {
    released.push("repair");
  };
  const fake = (async (operation: string) =>
    operation === "bootstrap"
      ? { run, credentials: {} }
      : operation === "store"
        ? run
        : null) as typeof rpc;
  runner.store = remoteStore(fake);
  const code = await Effect.runPromise(
    workerLifecycle({
      runId: run.id,
      hardEnd: Date.now() + 180000,
      rpc: fake,
      runner,
      shutdown: new AbortController().signal,
    }),
  );
  assert.equal(code, 1);
  assert.deepEqual(released.sort(), ["executor", "repair"]);
});

// Failure cases: a server that closed an idle kept-alive connection fails the
// next call; a resend gets a new request ID, so the server's journal cannot
// recognize a repeated write; an HTTP error, cancellation, or a second reset is
// resent and hidden; resends never stop.
test("worker calls resend a request lost on a closed connection", async () => {
  process.env.LUX_TEST_TRANSPORT = "1";
  const received: { requestId: string; reset: boolean }[] = [];
  let mode = "reset-once";
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const reset =
      mode === "reset-always" || (mode === "reset-once" && !received.length);
    received.push({ requestId: JSON.parse(body).requestId, reset });
    if (reset) return request.socket.destroy();
    response.writeHead(mode === "http-error" ? 500 : 200, {
      "content-type": "application/json",
    });
    response.end(
      JSON.stringify(
        mode === "http-error" ? { error: "Failed." } : { value: "saved" },
      ),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const rpc = remoteConnection(
    `http://127.0.0.1:${address.port}`,
    "run",
    "fixture",
  );
  try {
    assert.equal(await rpc("store", "put", ["value"]), "saved");
    assert.equal(received.length, 2);
    assert.equal(received[0]!.requestId, received[1]!.requestId);

    for (const [next, attempts] of [
      ["reset-always", 2],
      ["http-error", 1],
    ] as const) {
      mode = next;
      received.length = 0;
      await assert.rejects(rpc("store", "put", ["value"]));
      assert.equal(received.length, attempts, next);
    }

    mode = "reset-always";
    received.length = 0;
    const cancelled = new AbortController();
    const call = rpc("store", "put", ["value"], cancelled.signal);
    cancelled.abort();
    await assert.rejects(call);
    assert(received.length <= 1);
  } finally {
    server.close();
  }
});
