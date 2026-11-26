import { randomBytes, randomUUID } from "node:crypto";
import { ensure, type Run } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
import { digest, seal } from "./secrets.ts";
import { recordReservation } from "./account-allowances.ts";
import { executionCheck } from "./execution-readiness.ts";
import { runLimits } from "./run-limits.ts";

export async function queueLocalWorker(
  store: PostgresStore,
  run: Run,
  minutes: number,
) {
  const readiness = executionCheck("local_worker");
  ensure(readiness.status === "pass", readiness.detail, 503);
  ensure(run.execution === "local_worker", "Local execution is required.", 409);
  const token = randomBytes(32).toString("base64url");
  const attempt = randomUUID();
  const queued = await store.query(
    `INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,expires_at)
     VALUES($1,$2,$3,$4,$5,$6)
     ON CONFLICT(run_id) DO UPDATE SET state='queued',token_hash=EXCLUDED.token_hash,
       token_box=EXCLUDED.token_box,attempt_id=EXCLUDED.attempt_id,expires_at=EXCLUDED.expires_at,
       machine_id=NULL,started_at=NULL,compute_stopped_at=NULL,heartbeat_at=NULL,error=NULL,
       rpc_count=0,rpc_window=now(),rpc_window_count=0
     WHERE lux_jobs.state='retired' RETURNING run_id`,
    [
      run.id,
      store.owner,
      digest(token),
      seal(token, run.id),
      attempt,
      new Date(Date.now() + (runLimits(run).minutes + 10) * 60000),
    ],
  );
  ensure(
    queued.rowCount,
    "Worker cleanup must finish before another allocation.",
    409,
  );
  await recordReservation(store, run.id, attempt, minutes);
}
