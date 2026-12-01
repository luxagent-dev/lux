import { log } from "./operational-logs.ts";
import { z } from "zod";
import type { Pool } from "pg";
import { database, PostgresStore } from "./postgres.ts";
import { queueCostAlert } from "./outgoing-webhook.ts";
import { runSourceCosts } from "./costs.ts";

const thresholdSchema = z
  .object({ thresholdCents: z.number().int().min(1).max(100000000).nullable() })
  .strict();

export async function costAlertSettings(store: PostgresStore) {
  const row = (
    await store.query(
      "SELECT threshold_cents,alerted_month::text AS alerted_month FROM lux_cost_alerts WHERE owner=$1",
      [store.owner],
    )
  ).rows[0];
  return {
    thresholdCents: row?.threshold_cents ?? null,
    alertedMonth: row?.alerted_month ?? null,
  };
}

export async function setCostAlert(store: PostgresStore, input: unknown) {
  const { thresholdCents } = thresholdSchema.parse(input);
  await store.query(
    `INSERT INTO lux_cost_alerts(owner,threshold_cents) VALUES($1,$2)
     ON CONFLICT(owner) DO UPDATE SET threshold_cents=$2,checked_at=NULL`,
    [store.owner, thresholdCents],
  );
  return costAlertSettings(store);
}

export async function monthlyCost(
  store: PostgresStore,
  bySource?: Awaited<ReturnType<typeof runSourceCosts>>,
) {
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);
  const sources = bySource || (await runSourceCosts(store));
  const workers = await store.query(
    `SELECT w.worker_estimated_usd_micros,w.machine_started_at,w.machine_stopped_at,
         w.worker_nanos_per_second
       FROM lux_reservations w
       JOIN lux_records r ON r.owner=w.owner AND r.kind='run' AND r.id=w.run_id
       WHERE w.owner=$1 AND (r.data->>'createdAt')::timestamptz >= $2`,
    [store.owner, monthStart],
  );
  let workerMicros = 0;
  for (const row of workers.rows) {
    if (row.worker_estimated_usd_micros !== null) {
      workerMicros += Number(row.worker_estimated_usd_micros);
      continue;
    }
    if (row.worker_nanos_per_second === null) continue;
    if (!row.machine_started_at) continue;
    const started = new Date(row.machine_started_at).getTime();
    const stopped = row.machine_stopped_at
      ? new Date(row.machine_stopped_at).getTime()
      : Date.now();
    workerMicros += Math.ceil(
      (Math.max(0, Math.ceil((stopped - started) / 1000)) *
        Number(row.worker_nanos_per_second)) /
        1000,
    );
  }
  return {
    month: monthStart.toISOString().slice(0, 7),
    modelEstimatedMicros: sources.sources.reduce(
      (sum, item) => sum + item.modelEstimatedMicros,
      0,
    ),
    workerEstimatedMicros: workerMicros,
    sandboxEstimatedMicros: sources.sources.reduce(
      (sum, item) => sum + item.sandboxEstimatedMicros,
      0,
    ),
  };
}

export async function checkCostAlerts(
  limit = 3,
  pool: Pool = database(),
  deadline = Date.now() + 15000,
) {
  const due = await pool.query(
    `SELECT owner FROM lux_cost_alerts
     WHERE threshold_cents IS NOT NULL
       AND alerted_month IS DISTINCT FROM date_trunc('month',now() AT TIME ZONE 'UTC')::date
       AND (checked_at IS NULL OR checked_at<now()-interval '5 minutes')
     ORDER BY checked_at NULLS FIRST LIMIT $1`,
    [limit],
  );
  for (const { owner } of due.rows) {
    if (Date.now() >= deadline) break;
    const store = new PostgresStore(owner, pool);
    try {
      await store.transaction(async () => {
        const settings = (
          await store.query(
            `SELECT threshold_cents,alerted_month::text AS alerted_month,
              alerted_month=date_trunc('month',now() AT TIME ZONE 'UTC')::date AS already_alerted
             FROM lux_cost_alerts WHERE owner=$1 FOR UPDATE`,
            [owner],
          )
        ).rows[0];
        if (
          !settings ||
          settings.threshold_cents === null ||
          settings.already_alerted
        )
          return;
        const cost = await monthlyCost(store);
        const totalMicros =
          cost.modelEstimatedMicros +
          cost.workerEstimatedMicros +
          cost.sandboxEstimatedMicros;
        const month = `${cost.month}-01`;
        if (
          totalMicros >= settings.threshold_cents * 10000 &&
          settings.alerted_month !== month
        ) {
          await queueCostAlert(
            store,
            cost.month,
            settings.threshold_cents,
            totalMicros,
          );
          await store.query(
            "UPDATE lux_cost_alerts SET alerted_month=$2,checked_at=now() WHERE owner=$1",
            [owner, month],
          );
        } else
          await store.query(
            "UPDATE lux_cost_alerts SET checked_at=now() WHERE owner=$1",
            [owner],
          );
      });
    } catch (error) {
      log.error("Cost alert check needs another attempt.", error);
    }
  }
}
