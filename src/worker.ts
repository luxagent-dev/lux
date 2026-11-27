import {
  operationalLogs,
  flushLogs,
  withLogContext,
} from "./operational-logs.ts";
import { log } from "./operational-logs.ts";
import { remoteConnection, remoteStore, RemoteAgentsAPI } from "./remote.ts";
import { Runner } from "./runner.ts";
import { ensure, UserError } from "./domain.ts";
import type { Run } from "./domain.ts";
import type { LoginCredentials } from "./domain.ts";
import { WORKER_PROTOCOL } from "./worker-protocol.ts";
import { MAX_WORKER_MINUTES } from "./run-limits.ts";

const runId = process.env.LUX_RUN_ID,
  origin = process.env.APP_ORIGIN,
  token = process.env.LUX_RUN_TOKEN;
ensure(runId && origin && token, "Worker configuration is missing.");
const hardEnd = Number(process.env.LUX_EXPIRES_AT);
ensure(
  Number.isFinite(hardEnd) && hardEnd > Date.now(),
  "Worker allocation expired.",
);
// This timer is independent of the agent, network calls, and pause state.
setTimeout(
  () => process.exit(1),
  Math.min(hardEnd - Date.now(), MAX_WORKER_MINUTES * 60000),
).unref();
const rpc = remoteConnection(origin, runId, token),
  store = remoteStore(rpc),
  runner = new Runner(store, new RemoteAgentsAPI(rpc));
operationalLogs().forward((events, signal) =>
  rpc("logs", "batch", [events], signal).then(() => {}),
);
let stopping = false;
let failureStage = "bootstrap";
process.on("SIGTERM", () => {
  stopping = true;
});
process.on("SIGINT", () => {
  stopping = true;
});
await withLogContext({ runId, service: "lux-worker" }, async () => {
  try {
    log.info("Worker started");
    const boot = await rpc<{
      run: Run;
      credentials: Record<string, string>;
      login?: LoginCredentials;
    }>("bootstrap", "get", [
      WORKER_PROTOCOL,
      "verify-fix-v1",
      "login-credentials-v1",
      "continue-run-v1",
      "software-computer-v1",
      "repair-v1",
    ]);
    runner.publishRepair = (run, payload) =>
      rpc("repair", "publish", [payload]);
    if (boot.login)
      runner.executor.login = {
        projectId: boot.run.snapshot.project.id,
        ...boot.login,
      };
    for (const [name, value] of Object.entries(boot.credentials)) {
      ensure(
        /^LUX_TARGET_[A-Z0-9_]+$/.test(name),
        "Invalid target credential name.",
      );
      process.env[name] = value;
    }
    if (!["queued", "stopping", "pausing"].includes(boot.run.state)) {
      await store.update("run", runId, {
        state: "pausing",
        remainingMs: Math.max(0, boot.run.deadline - Date.now()),
        error:
          "Worker restarted. Review state before resuming; browser identities were lost.",
      });
    }
    for (;;) {
      failureStage = "heartbeat";
      const command = await rpc<{
        id: string;
        command: string;
        message?: string;
      } | null>("heartbeat", "get");
      if (command) {
        try {
          if (["resume", "message"].includes(command.command))
            await runner.control(runId, command.command, command.message);
          await rpc("ack", "done", [command.id]);
        } catch {
          await store.event(
            runId,
            "Control command could not be applied. Review the run state.",
          );
          await rpc("ack", "done", [command.id]);
        }
      }
      failureStage = "load-run";
      let run = await store.get("run", runId);
      if (stopping || Date.now() > hardEnd - 120000) {
        await store.update("run", runId, {
          state: "stopping",
          stopReason: "Worker shutdown or allocation limit",
        });
        run = await store.get("run", runId);
      }
      if (["completed", "stopped", "failed"].includes(run.state)) break;
      if (!["paused", "blocked"].includes(run.state)) {
        failureStage = "run-step";
        try {
          await runner.step(runId);
          if (
            ["completed", "stopped", "failed"].includes(
              (await store.get("run", runId)).state,
            )
          )
            break;
        } catch (error) {
          const current = await store.get("run", runId);
          if (run.state !== "stopping" && current.state === "stopping")
            continue;
          const message = runner.executor.redact(
            error instanceof UserError
              ? error.message
              : "Worker operation failed. Review saved evidence before continuing.",
          );
          await store.update("run", runId, {
            state: "blocked",
            error: message,
          });
          await store.event(runId, `Run blocked: ${message}`);
          // Exit so reconciliation removes compute and cancels paid model work.
          process.exitCode = 1;
          break;
        }
      }
      failureStage = "wait";
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  } catch (error) {
    try {
      await rpc("failure", "report", [failureStage]);
    } catch {}
    // The fixed stage names contain no target or provider data.
    log.error(
      `Worker stopped during ${failureStage}. Reconciliation is required.`,
      error,
    );
    process.exitCode = 1;
  } finally {
    await runner.executor.close();
    await runner.closeRepair(runId);
    log.info("Worker stopped");
    await flushLogs();
  }
});
