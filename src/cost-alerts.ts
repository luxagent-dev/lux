import { log } from "./operational-logs.ts";
import * as z from "zod";
import type { Pool } from "pg";
import { database, PostgresStore } from "./postgres.ts";
import { queueCostAlert } from "./outgoing-webhook.ts";
import { runSourceCosts } from "./costs.ts";
import { eachOwnerTogether } from "./settled.ts";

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
  const sources = bySource || (await runSourceCosts(store));
  return {
    month: sources.month,
    modelEstimatedMicros: sources.sources.reduce(
      (sum, item) => sum + item.modelEstimatedMicros,
      0,
    ),
    workerEstimatedMicros: sources.workerProviderEstimatedMicros,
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
  const check = async ({ owner }: { owner: string }) => {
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
  };
  // Adding up a large account is slow.
  await eachOwnerTogether<{ owner: string }>(due.rows, deadline, check);
}
