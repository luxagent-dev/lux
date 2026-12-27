import * as Effect from "effect/Effect";
import {
  operationalLogs,
  flushLogs,
  withLogContext,
  log,
} from "./operational-logs.ts";
import { remoteConnection, remoteStore, RemoteAgentsAPI } from "./remote.ts";
import { Runner } from "./runner.ts";
import type { Run } from "./domain.ts";
import { ensure } from "./domain.ts";
import { MAX_WORKER_MINUTES } from "./run-limits.ts";
import { workerLifecycle } from "./worker-lifecycle.ts";
import { connectorTargetPolicy } from "./connector-target-policy.ts";

const runId = process.env.LUX_RUN_ID,
  origin = process.env.APP_ORIGIN,
  token = process.env.LUX_RUN_TOKEN;
ensure(runId && origin && token, "Worker configuration is missing.");
const hardEnd = Math.min(
  Number(process.env.LUX_EXPIRES_AT),
  Date.now() + MAX_WORKER_MINUTES * 60000,
);
ensure(
  Number.isFinite(hardEnd) && hardEnd > Date.now(),
  "Worker allocation expired.",
);
// Independent process bound: even a stuck native finalizer cannot extend paid
// compute. The dispatcher owns recovery after this forced exit.
// Keep this unref'ed guard armed until process exit: a failed release can leave
// native handles alive after the Effect program and its finalizers finish.
setTimeout(() => process.exit(1), hardEnd - Date.now()).unref();
const policy = connectorTargetPolicy(
  process.env.LUX_CONNECTOR_TARGET_ORIGINS,
  () =>
    log.warn(
      "The connector host did not send its approved targets. This run is held to the targets it started with. Update the luxagent package on the connector host.",
    ),
);
const checkRun = (run: Run) => policy.checkRun(run);
const rpc = remoteConnection(origin, runId, token);
operationalLogs().forward((events, signal) =>
  rpc("logs", "batch", [events], signal).then(() => {}),
);
await withLogContext({ runId, service: "lux-worker" }, async () => {
  try {
    log.info("Worker started");
    process.exitCode = await Effect.runPromise(
      workerLifecycle({
        runId,
        hardEnd,
        rpc,
        checkRun,
        runner: new Runner(
          remoteStore(rpc, checkRun),
          new RemoteAgentsAPI(rpc),
          policy,
        ),
      }),
    );
  } catch (error) {
    log.error("Worker crashed", error);
    throw error;
  } finally {
    log.info("Worker stopped");
    await flushLogs();
  }
});
