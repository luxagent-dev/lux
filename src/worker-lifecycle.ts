import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { log, logDetail } from "./operational-logs.ts";
import { ensure, UserError } from "./domain.ts";
import type { LoginCredentials, Run, RunApiToken } from "./domain.ts";
import type { Runner } from "./runner.ts";
import type { RPC } from "./remote.ts";
import { executionTask } from "./execution-scope.ts";
import { WORKER_PROTOCOL } from "./worker-protocol.ts";
import { terminalRun } from "./run-transitions.ts";

type Stage = "bootstrap" | "heartbeat" | "load-run" | "run-step" | "wait";
class WorkerFailure extends Data.TaggedError("WorkerFailure")<{
  stage: Stage;
  cause: unknown;
}> {}

function processShutdown() {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.on("SIGTERM", stop);
      process.on("SIGINT", stop);
      return { signal: controller.signal, stop };
    }),
    ({ stop }) =>
      Effect.sync(() => {
        process.off("SIGTERM", stop);
        process.off("SIGINT", stop);
      }),
  ).pipe(Effect.map(({ signal }) => signal));
}

function whenShutdown(signal: AbortSignal) {
  return Effect.callback<void>((resume) => {
    const stop = () => resume(Effect.void);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", stop));
  });
}

export function workerLifecycle(options: {
  runId: string;
  hardEnd: number;
  rpc: RPC;
  runner: Runner;
  checkRun?: (run: Run) => void;
  shutdown?: AbortSignal;
}) {
  const { runId, hardEnd, rpc, runner } = options;
  const store = runner.store;
  const workerFailure = (stage: Stage, cause: unknown) => {
    if (cause instanceof WorkerFailure) return cause;
    const failure = new WorkerFailure({
      stage,
      cause: runner.executor.redact(logDetail(cause)),
    });
    // Keep an Error and the original stack prefix for the bounded logger.
    // A plain detail object would lose its entire cause when truncated.
    if (cause instanceof Error) {
      failure.message = runner.executor.redact(cause.message);
      failure.stack = runner.executor.redact(cause.stack);
    }
    return failure;
  };
  const operation = <A>(
    stage: Stage,
    task: (signal: AbortSignal) => PromiseLike<A> | A,
  ) =>
    Effect.tryPromise({
      try: async (signal) => task(signal),
      // Capture safe causes while target credentials and identities still exist;
      // finalizers can release them before the failure reaches the process log.
      catch: (cause) => workerFailure(stage, cause),
    });
  // Worker execution: bootstrap -> active -> draining -> released.
  // Event             | Condition              | Transition / effect
  // restart           | nonterminal saved run  | pause for review
  // user pause        | active action          | settle; preserve identity
  // stop/deadline     | active action          | interrupt, settle, then clean
  // repeated shutdown | already draining       | continue cleaning
  // unknown write     | interrupted/failed I/O | retain journal; reconcile
  // process death     | any phase              | dispatcher recovery
  const program = Effect.scoped(
    Effect.gen(function* () {
      const shutdown = options.shutdown || (yield* processShutdown());
      // Independent finalizers: a failed release must not skip another resource.
      yield* Effect.addFinalizer(() =>
        operation("run-step", () => runner.closeRepair(runId)).pipe(
          Effect.orDie,
        ),
      );
      yield* Effect.addFinalizer(() =>
        operation("run-step", () => runner.executor.close()).pipe(Effect.orDie),
      );
      const boot = yield* Effect.raceFirst(
        operation("bootstrap", (signal) =>
          rpc<{
            run: Run;
            credentials: Record<string, string>;
            login?: LoginCredentials;
            apiTokens?: RunApiToken[];
          }>(
            "bootstrap",
            "get",
            [
              WORKER_PROTOCOL,
              "verify-fix-v1",
              "login-credentials-v1",
              "continue-run-v1",
              "software-computer-v1",
              "repair-v1",
              "api-tokens-v1",
            ],
            signal,
          ),
        ),
        whenShutdown(shutdown).pipe(
          Effect.andThen(
            Effect.fail(
              new WorkerFailure({ stage: "bootstrap", cause: "shutdown" }),
            ),
          ),
        ),
      );
      if (options.checkRun)
        yield* operation("bootstrap", () => options.checkRun?.(boot.run));
      runner.publishRepair = (_run, payload) =>
        rpc("repair", "publish", [payload]);
      runner.executor.useRunAccess(boot.run.snapshot.project.id, {
        login: boot.login,
        apiTokens: boot.apiTokens,
      });
      for (const [name, value] of Object.entries(boot.credentials)) {
        yield* operation("bootstrap", () =>
          ensure(
            /^LUX_TARGET_[A-Z0-9_]+$/.test(name),
            "Invalid target credential name.",
          ),
        );
        const prior = process.env[name];
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            process.env[name] = value;
          }),
          () =>
            Effect.sync(() => {
              if (prior === undefined) delete process.env[name];
              else process.env[name] = prior;
            }),
        );
      }
      if (
        !terminalRun(boot.run.state) &&
        !["queued", "stopping", "cleaning", "pausing"].includes(boot.run.state)
      ) {
        yield* operation("bootstrap", () =>
          store.update("run", runId, {
            state: "pausing",
            remainingMs: Math.max(0, boot.run.deadline - Date.now()),
            error:
              "Worker restarted. Review state before resuming; browser identities were lost.",
          }),
        );
      }
      // Interrupt active work only. Cleanup owns the allocation reserve and must
      // not be cancelled repeatedly by the same shutdown signal.
      const pollStop = Effect.gen(function* () {
        for (;;) {
          // Ordinary short steps need no extra control requests. Poll only
          // while an operation is still in flight after the first second.
          yield* Effect.sleep(1000);
          const current = yield* operation("load-run", (signal) =>
            rpc<Run>("store", "get", ["run", runId], signal),
          );
          if (terminalRun(current.state) || current.state === "stopping")
            return;
          if (
            !["paused", "pausing", "blocked"].includes(current.state) &&
            Date.now() >= current.deadline
          )
            return;
        }
      });
      const stopRequested = Effect.raceAllFirst([
        pollStop,
        whenShutdown(shutdown),
        Effect.suspend(() =>
          Effect.sleep(Math.max(0, hardEnd - 120000 - Date.now())),
        ),
      ]);
      let phase: "active" | "draining" = "active";
      for (;;) {
        let run = yield* operation("load-run", () => store.get("run", runId));
        if (terminalRun(run.state)) return 0;
        // Latch the stop intent. An interrupted write can journal its unknown
        // outcome as blocked; that must not strand a paid worker instead of
        // proceeding to reconciliation and registered cleanup.
        if (
          shutdown.aborted ||
          Date.now() >= hardEnd - 120000 ||
          (!["paused", "pausing", "blocked"].includes(run.state) &&
            Date.now() >= run.deadline)
        )
          phase = "draining";
        if (
          phase === "draining" &&
          !["stopping", "cleaning"].includes(run.state)
        ) {
          yield* operation("load-run", () =>
            store.update("run", runId, {
              state: "stopping",
              stopReason:
                shutdown.aborted || Date.now() >= hardEnd - 120000
                  ? "Worker shutdown or allocation limit"
                  : "Run limit reached",
            }),
          );
          run = yield* operation("load-run", () => store.get("run", runId));
        }
        const command = yield* operation("heartbeat", () =>
          rpc<{
            id: string;
            command: string;
            message?: string;
          } | null>("heartbeat", "get"),
        );
        if (command) {
          yield* operation("heartbeat", async () => {
            try {
              if (["resume", "message"].includes(command.command))
                await runner.control(runId, command.command, command.message);
            } catch (error) {
              log.error("Control command could not be applied", error);
              await store.event(
                runId,
                "Control command could not be applied. Review the run state.",
              );
            }
            // A lost acknowledgement must not resend the control operation.
            await rpc("ack", "done", [command.id]);
          });
        }
        if (!["paused", "blocked"].includes(run.state)) {
          const step = executionTask(() => runner.step(runId)).pipe(
            Effect.as("settled" as const),
          );
          const attempt: Effect.Effect<"settled" | "interrupted", unknown> = [
            "stopping",
            "cleaning",
          ].includes(run.state)
            ? step
            : Effect.raceFirst(
                step,
                stopRequested.pipe(Effect.as("interrupted" as const)),
              );
          const result = yield* Effect.result(attempt);
          if (result._tag === "Success" && result.success === "interrupted") {
            phase = "draining";
            continue;
          }
          if (result._tag === "Failure") {
            if (result.failure instanceof WorkerFailure)
              return yield* Effect.fail(result.failure);
            const current = yield* operation("load-run", () =>
              store.get("run", runId),
            );
            if (
              run.state !== current.state &&
              ["stopping", "pausing"].includes(current.state)
            )
              continue;
            const message = runner.executor.redact(
              result.failure instanceof UserError
                ? result.failure.message
                : "Worker operation failed. Review saved evidence before continuing.",
            );
            log.error(
              "Worker operation failed",
              workerFailure("run-step", result.failure),
            );
            yield* operation("run-step", async () => {
              await store.update("run", runId, {
                state: "blocked",
                error: message,
              });
              await store.event(runId, `Run blocked: ${message}`);
            });
            return 1;
          }
        }
        const current = yield* operation("load-run", () =>
          store.get("run", runId),
        );
        if (terminalRun(current.state)) return 0;
        // A known transition already gives us work to do. Poll only while the
        // run is waiting in the same state, rather than delaying cleanup/pause.
        if (current.state !== run.state) continue;
        yield* Effect.raceFirst(Effect.sleep(2000), whenShutdown(shutdown));
      }
    }),
  );
  return program.pipe(
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        const failure = Cause.squash(cause);
        const stage =
          failure instanceof WorkerFailure ? failure.stage : "run-step";
        // Fixed stage names only: SDK errors can contain target credentials.
        yield* operation(stage, () => rpc("failure", "report", [stage])).pipe(
          Effect.ignore,
        );
        log.error(
          `Worker stopped during ${stage}. Reconciliation is required.`,
          workerFailure(stage, failure),
        );
        return 1;
      }),
    ),
  );
}
