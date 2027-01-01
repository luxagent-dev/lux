import { log, withLogContext } from "./operational-logs.ts";
import { deleteEvidenceBatch, listRunEvidence } from "./evidence-bucket.ts";
import { database, PostgresStore } from "./postgres.ts";
import { eachOwnerTogether } from "./settled.ts";
import { evidenceRetentionSchema, ensure } from "./domain.ts";

// The time a run's retention period counts from.
const expiryBasis = `COALESCE(r.data->>'completedAt',r.data->>'updatedAt',r.data->>'createdAt')`;
export const evidenceExpiresAt = `${expiryBasis}::timestamptz
    + make_interval(days => COALESCE(p.days,30))`;
// Runs r that may hold expired data, or will within a day. markCleanedRuns
// removes the others by setting evidenceSweptFor. Runs newer than the shortest
// retention any account has cannot have expired, and the lux_runs_expiry index
// skips them. Saved times are UTC text, so they compare in time order; the
// extra day covers any difference in format. nextDispatchDue relies on it too:
// it plans at most six hours ahead.
export const cleanupPending = `r.data->>'evidenceSweptFor' IS DISTINCT FROM ${expiryBasis}
  AND ${expiryBasis} <= (SELECT to_char(now() AT TIME ZONE 'UTC'+interval '1 day'
    -make_interval(days => LEAST(30,min(days))),'YYYY-MM-DD"T"HH24:MI:SS') FROM lux_evidence_retention)`;
// Joins evidence e to its run r. Compare text, not uuid: the text form lets
// Postgres look up an expired run's evidence through lux_records_run instead
// of reading all of the account's evidence for every run.
export const evidenceRun = `r.owner=e.owner AND r.kind='run' AND e.data->>'runId'=r.id::text`;
export const expiredRun = `(r.data->>'state' IN ('completed','stopped','failed')
    OR (r.data->>'state'='blocked' AND r.data->>'completedAt' IS NOT NULL))
  AND ${evidenceExpiresAt} <= now()`;

export async function evidenceRetention(store: PostgresStore) {
  const result = await store.query(
    "SELECT COALESCE((SELECT days FROM lux_evidence_retention WHERE owner=$1),30)::int AS days",
    [store.owner],
  );
  return result.rows[0] as { days: number };
}

export async function saveEvidenceRetention(
  store: PostgresStore,
  input: unknown,
) {
  const { days } = evidenceRetentionSchema.parse(input);
  await store.transaction(() =>
    store.query(
      `INSERT INTO lux_evidence_retention(owner,days) VALUES($1,$2)
       ON CONFLICT(owner) DO UPDATE SET days=EXCLUDED.days`,
      [store.owner, days],
    ),
  );
  return { days };
}

export async function evidenceExpired(store: PostgresStore, runId: string) {
  const result = await store.query(
    `SELECT (${expiredRun}) AS expired FROM lux_records r
     LEFT JOIN lux_evidence_retention p ON p.owner=r.owner
     WHERE r.owner=$1 AND r.kind='run' AND r.id=$2`,
    [store.owner, runId],
  );
  return result.rows[0]?.expired === true;
}

export async function evidenceMaintenanceStatus() {
  const result = await database().query(`WITH backlog AS (
    SELECT count(*)::int AS pending,
      min(COALESCE(r.data->>'completedAt',r.data->>'updatedAt',r.data->>'createdAt')::timestamptz+make_interval(days=>COALESCE(p.days,30))) AS oldest_expired_at
    FROM lux_records e JOIN lux_records r ON ${evidenceRun}
    LEFT JOIN lux_evidence_retention p ON p.owner=r.owner WHERE e.kind='evidence' AND ${cleanupPending} AND ${expiredRun}
    ), maintenance AS (SELECT
    COALESCE(sum(attempted_objects),0)::text AS attempted_objects,
    COALESCE(sum(deleted_objects),0)::text AS deleted_objects,
    COALESCE(sum(failed_objects),0)::text AS failed_objects
    FROM lux_evidence_maintenance)
    SELECT * FROM backlog CROSS JOIN maintenance`);
  const row = result.rows[0]!;
  return {
    ...row,
    oldest_expired_at: row.oldest_expired_at?.toISOString() || null,
    oldest_expired_age_seconds: row.oldest_expired_at
      ? Math.max(
          0,
          Math.floor((Date.now() - row.oldest_expired_at.getTime()) / 1000),
        )
      : 0,
  };
}

async function purgeReplay(store: PostgresStore, runIds: string[]) {
  if (!runIds.length) return;
  // Let an already leased publication finish recording its result and link.
  // The next sweep applies ordinary retention once it finishes or times out.
  const eligible = `r.owner=$1 AND r.kind='run' AND r.id=ANY($2::uuid[]) AND ${expiredRun}
    AND NOT EXISTS(SELECT 1 FROM lux_records e WHERE e.owner=r.owner AND e.kind='evidence' AND e.data->>'runId'=r.id::text)`;
  await store.query(
    `DELETE FROM lux_repair_approvals s USING lux_records r LEFT JOIN lux_evidence_retention p ON p.owner=r.owner WHERE s.owner=r.owner AND (s.source_run_id=r.id OR s.run_id=r.id) AND (s.lease IS NULL OR s.lease_until<=now()) AND ${eligible}`,
    [store.owner, runIds],
  );
  await store.query(
    `DELETE FROM lux_outcome_publications s USING lux_records r LEFT JOIN lux_evidence_retention p ON p.owner=r.owner WHERE s.owner=r.owner AND s.discovery_run_id=r.id AND ${eligible}`,
    [store.owner, runIds],
  );
  for (const [table, alias, terminal] of [
    ["lux_outcome_publications", "s", "AND s.owner=r.owner"],
    ["lux_trace_secrets", "s", "AND s.owner=r.owner"],
    ["lux_calls", "s", "AND s.owner=r.owner AND s.state='done'"],
    ["lux_rpc", "s", "AND s.state IN ('done','rejected')"],
    // Messages sent to a finished run are never read again, even unread ones.
    ["lux_commands", "s", "AND s.owner=r.owner"],
  ])
    await store.query(
      `DELETE FROM ${table} ${alias} USING lux_records r LEFT JOIN lux_evidence_retention p ON p.owner=r.owner WHERE s.run_id=r.id AND ${eligible} ${terminal}`,
      [store.owner, runIds],
    );
}

function storageFailure(error: unknown) {
  const metadata = (
    error as {
      $metadata?: { httpStatusCode?: number; requestId?: string };
    } | null
  )?.$metadata;
  return {
    error,
    storageStatus: metadata?.httpStatusCode,
    storageRequestId: metadata?.requestId,
  };
}
function reportDeletionFailure(
  owner: string,
  rows: { runId: string; id: string }[],
  details: Record<string, unknown>,
) {
  const runs = [...new Set(rows.map((row) => row.runId))];
  withLogContext(
    { owner, ...(runs.length === 1 ? { runId: runs[0] } : {}) },
    () =>
      log.error("Evidence storage deletion needs another attempt.", {
        count: rows.length,
        evidenceIds: rows.map((row) => row.id),
        ...details,
      }),
  );
}

// At most 100 objects and one storage request per selected account. Owner-level
// attempt clocks survive successful deletion, so failed accounts rotate fairly.
// `finished` means that it had time to look at everything and found nothing.
export async function deleteExpiredEvidence(
  limit = 100,
  deadline = Date.now() + 5000,
) {
  ensure(
    Number.isInteger(limit) && limit >= 1 && limit <= 100,
    "Evidence maintenance allows one to 100 objects.",
  );
  ensure(Number.isFinite(deadline), "Invalid evidence maintenance deadline.");
  const started = Date.now();
  deadline = Math.min(deadline, started + 10000);
  if (started >= deadline) return { deleted: 0, finished: false };
  // Lines quoted from a private repository go with the run's evidence.
  await database().query(
    `DELETE FROM lux_private_code c USING lux_records r
       LEFT JOIN lux_evidence_retention p ON p.owner=r.owner
     WHERE r.owner=c.owner AND r.kind='run' AND r.id=c.run_id AND ${expiredRun}`,
  );
  const candidates = await database().query(
    `WITH expired AS (
    SELECT e.owner,e.id,e.sequence,e.evidence_cleanup_attempted_at,
      m.attempted_at AS owner_attempted_at,
      row_number() OVER(PARTITION BY e.owner ORDER BY e.evidence_cleanup_attempted_at NULLS FIRST,e.sequence) AS rank
    FROM lux_records e JOIN lux_records r ON ${evidenceRun}
    LEFT JOIN lux_evidence_retention p ON p.owner=r.owner
    LEFT JOIN lux_evidence_maintenance m ON m.owner=e.owner
    WHERE e.kind='evidence' AND ${cleanupPending} AND ${expiredRun}
      AND (e.evidence_cleanup_attempted_at IS NULL OR e.evidence_cleanup_attempted_at<now()-interval '1 minute'))
    SELECT owner,id FROM expired ORDER BY owner_attempted_at NULLS FIRST,rank,sequence LIMIT $1`,
    [limit],
  );
  const owners = new Map<string, string[]>();
  for (const row of candidates.rows) {
    const ids = owners.get(row.owner) || [];
    ids.push(row.id);
    owners.set(row.owner, ids);
  }
  let deleted = 0,
    requests = 0,
    attempted = 0;
  const batches = [...owners].map(([owner, ids]) => ({ owner, ids }));
  // Each batch waits for storage, so one account doesn't hold up the others.
  await eachOwnerTogether(batches, deadline, async ({ owner, ids }) => {
    const store = new PostgresStore(owner);
    try {
      const removed = await store.transaction(async () => {
        const rows = (
          await store.query(
            `SELECT e.id,e.data->>'runId' AS "runId",e.data->'blob'->>'key' AS key
          FROM lux_records e JOIN lux_records r ON ${evidenceRun}
          LEFT JOIN lux_evidence_retention p ON p.owner=r.owner WHERE e.owner=$1 AND e.kind='evidence' AND e.id=ANY($2::uuid[]) AND ${expiredRun} FOR UPDATE OF e`,
            [owner, ids],
          )
        ).rows as { id: string; runId: string; key: string }[];
        if (!rows.length || Date.now() >= deadline) return;
        await store.query(
          "UPDATE lux_records SET evidence_cleanup_attempted_at=now() WHERE owner=$1 AND kind='evidence' AND id=ANY($2::uuid[])",
          [owner, rows.map((row) => row.id)],
        );
        await store.query(
          `INSERT INTO lux_evidence_maintenance(owner,attempted_at,attempted_objects) VALUES($1,now(),$2)
          ON CONFLICT(owner) DO UPDATE SET attempted_at=now(),attempted_objects=lux_evidence_maintenance.attempted_objects+$2`,
          [owner, rows.length],
        );
        attempted += rows.length;
        let confirmed = new Set<string>();
        try {
          requests++;
          const result = await deleteEvidenceBatch(owner, rows, deadline);
          confirmed = result.confirmed;
          if (result.rejected.length)
            reportDeletionFailure(owner, rows, {
              rejected: result.rejected,
              storageRequestId: result.requestId,
            });
        } catch (error) {
          reportDeletionFailure(owner, rows, storageFailure(error));
        }
        if (confirmed.size) {
          await store.query(
            "DELETE FROM lux_records WHERE owner=$1 AND kind='evidence' AND id=ANY($2::uuid[])",
            [owner, [...confirmed]],
          );
          await purgeReplay(store, [
            ...new Set(
              rows
                .filter((row) => confirmed.has(row.id))
                .map((row) => row.runId),
            ),
          ]);
        }
        await store.query(
          `UPDATE lux_evidence_maintenance SET deleted_objects=deleted_objects+$2,failed_objects=failed_objects+$3,
          last_deleted_at=CASE WHEN $2>0 THEN now() ELSE last_deleted_at END WHERE owner=$1`,
          [owner, confirmed.size, rows.length - confirmed.size],
        );
        return confirmed.size;
      });
      deleted += removed || 0;
    } catch (error) {
      log.error("Evidence maintenance needs another attempt.", error);
    }
  });
  let finished = !candidates.rows.length;
  if (Date.now() < deadline) {
    const replay = await database().query(
      `SELECT r.owner,r.id FROM lux_records r LEFT JOIN lux_evidence_retention p ON p.owner=r.owner
      WHERE r.kind='run' AND ${cleanupPending} AND ${expiredRun} AND NOT EXISTS(SELECT 1 FROM lux_records e WHERE e.owner=r.owner AND e.kind='evidence' AND e.data->>'runId'=r.id::text)
      AND (EXISTS(SELECT 1 FROM lux_repair_approvals a WHERE a.owner=r.owner AND (a.run_id=r.id OR a.source_run_id=r.id)) OR EXISTS(SELECT 1 FROM lux_outcome_publications l WHERE l.owner=r.owner AND (l.run_id=r.id OR l.discovery_run_id=r.id)) OR EXISTS(SELECT 1 FROM lux_trace_secrets s WHERE s.owner=r.owner AND s.run_id=r.id) OR EXISTS(SELECT 1 FROM lux_calls c WHERE c.owner=r.owner AND c.run_id=r.id AND c.state='done') OR EXISTS(SELECT 1 FROM lux_rpc q WHERE q.run_id=r.id AND q.state IN ('done','rejected')) OR EXISTS(SELECT 1 FROM lux_commands m WHERE m.run_id=r.id))
      ORDER BY r.sequence LIMIT $1`,
      [limit],
    );
    if (replay.rows.length) finished = false;
    const groups = new Map<string, string[]>();
    for (const row of replay.rows) {
      const ids = groups.get(row.owner) || [];
      ids.push(row.id);
      groups.set(row.owner, ids);
    }
    for (const [owner, runIds] of groups) {
      if (Date.now() >= deadline) break;
      const store = new PostgresStore(owner);
      try {
        await store.transaction(() => purgeReplay(store, runIds));
      } catch (error) {
        log.error("Stored tool result deletion needs another attempt.", error);
      }
    }
  }
  if (Date.now() < deadline) {
    try {
      if (await markCleanedRuns()) finished = false;
    } catch (error) {
      finished = false;
      log.error("Marking cleaned runs needs another attempt.", error);
    }
  }
  const backlog =
    Date.now() + 100 < deadline ? await evidenceMaintenanceStatus() : null;
  log.info("evidence.maintenance", {
    attempted,
    deleted,
    requests,
    failed: attempted - deleted,
    elapsedMs: Date.now() - started,
    deadlineReached: Date.now() >= deadline,
    backlog,
  });
  return { deleted, finished: finished && Date.now() < deadline };
}

// Marks expired runs whose stored objects, evidence records and replay data are
// all gone, so retention checks stop revisiting them. A run with anything left
// stays pending until cleanup removes it. The marker names the finish time it
// covers: a run that finishes again is pending again. Bounded per tick, so
// existing history is marked over several ticks.
export async function markCleanedRuns(limit = 500) {
  ensure(
    Number.isInteger(limit) && limit >= 1 && limit <= 1000,
    "Mark one to 1,000 cleaned runs at a time.",
  );
  const result = await database().query(
    `UPDATE lux_records r SET data=r.data || jsonb_build_object('evidenceSweptFor',${expiryBasis})
    WHERE r.kind='run' AND (r.owner,r.id) IN (
      SELECT r.owner,r.id FROM lux_records r
      LEFT JOIN lux_evidence_retention p ON p.owner=r.owner
      JOIN lux_evidence_sweeps s ON s.owner=r.owner AND s.run_id=r.id AND s.completed_at IS NOT NULL
      WHERE r.kind='run' AND ${cleanupPending} AND ${expiredRun}
        AND NOT EXISTS(SELECT 1 FROM lux_records e WHERE e.owner=r.owner AND e.kind='evidence' AND e.data->>'runId'=r.id::text)
        AND NOT EXISTS(SELECT 1 FROM lux_repair_approvals a WHERE a.owner=r.owner AND (a.run_id=r.id OR a.source_run_id=r.id))
        AND NOT EXISTS(SELECT 1 FROM lux_outcome_publications l WHERE l.owner=r.owner AND (l.run_id=r.id OR l.discovery_run_id=r.id))
        AND NOT EXISTS(SELECT 1 FROM lux_trace_secrets t WHERE t.owner=r.owner AND t.run_id=r.id)
        AND NOT EXISTS(SELECT 1 FROM lux_calls c WHERE c.owner=r.owner AND c.run_id=r.id AND c.state='done')
        AND NOT EXISTS(SELECT 1 FROM lux_rpc q WHERE q.run_id=r.id AND q.state IN ('done','rejected'))
        AND NOT EXISTS(SELECT 1 FROM lux_commands m WHERE m.run_id=r.id)
        AND NOT EXISTS(SELECT 1 FROM lux_private_code q WHERE q.owner=r.owner AND q.run_id=r.id)
      ORDER BY r.sequence LIMIT $1)`,
    [limit],
  );
  return result.rowCount || 0;
}

// Runs are retained independently of evidence rows. Use that durable scope to
// discover uploads whose metadata rolled back or never committed after a crash.
// pending -> scanning (cursor) -> complete; partial deletion keeps the cursor,
// and a failed request records its attempt without advancing progress.
export async function sweepExpiredEvidence(
  limit = 100,
  deadline = Date.now() + 5000,
) {
  ensure(
    Number.isInteger(limit) && limit >= 1 && limit <= 100,
    "Evidence maintenance allows one to 100 objects.",
  );
  ensure(Number.isFinite(deadline), "Invalid evidence maintenance deadline.");
  deadline = Math.min(deadline, Date.now() + 5000);
  if (Date.now() >= deadline) return 0;
  const candidate = (
    await database().query(`SELECT r.owner,r.id FROM lux_records r
    LEFT JOIN lux_evidence_retention p ON p.owner=r.owner
    LEFT JOIN lux_evidence_sweeps s ON s.owner=r.owner AND s.run_id=r.id
    WHERE r.kind='run' AND ${cleanupPending} AND ${expiredRun} AND s.completed_at IS NULL
    AND (s.attempted_at IS NULL OR s.attempted_at<now()-interval '1 minute')
    ORDER BY s.attempted_at NULLS FIRST,r.sequence LIMIT 1`)
  ).rows[0];
  if (!candidate || Date.now() >= deadline) return 0;
  const store = new PostgresStore(candidate.owner);
  return store.transaction(async () => {
    // Retention changes use this account lock too. Recheck after acquiring it.
    const run = (
      await store.query(
        `SELECT r.id,s.cursor FROM lux_records r
      LEFT JOIN lux_evidence_retention p ON p.owner=r.owner
      LEFT JOIN lux_evidence_sweeps s ON s.owner=r.owner AND s.run_id=r.id
      WHERE r.owner=$1 AND r.kind='run' AND r.id=$2 AND ${expiredRun}
      AND s.completed_at IS NULL
      AND (s.attempted_at IS NULL OR s.attempted_at<now()-interval '1 minute')`,
        [store.owner, candidate.id],
      )
    ).rows[0];
    if (!run || Date.now() >= deadline) return 0;
    await store.query(
      "INSERT INTO lux_evidence_sweeps(owner,run_id) VALUES($1,$2) ON CONFLICT(owner,run_id) DO UPDATE SET attempted_at=now()",
      [store.owner, run.id],
    );
    let page: Awaited<ReturnType<typeof listRunEvidence>>;
    let confirmed: Set<string>;
    try {
      page = await listRunEvidence(
        store.owner,
        run.id,
        limit,
        run.cursor,
        deadline,
      );
      confirmed = new Set<string>();
      if (page.rows.length) {
        const result = await deleteEvidenceBatch(
          store.owner,
          page.rows,
          deadline,
        );
        confirmed = result.confirmed;
        if (result.rejected.length)
          reportDeletionFailure(store.owner, page.rows, {
            rejected: result.rejected,
            storageRequestId: result.requestId,
          });
      }
    } catch (error) {
      // Storage failures keep the attempt clock, allowing another run to rotate in.
      withLogContext({ owner: store.owner, runId: run.id }, () =>
        log.error(
          "Evidence prefix cleanup needs another attempt.",
          storageFailure(error),
        ),
      );
      return 0;
    }
    if (confirmed.size)
      await store.query(
        "DELETE FROM lux_records WHERE owner=$1 AND kind='evidence' AND data->>'runId'=$2 AND id=ANY($3::uuid[])",
        [store.owner, run.id, [...confirmed]],
      );
    if (confirmed.size === page.rows.length) {
      await store.query(
        "UPDATE lux_evidence_sweeps SET cursor=$3,completed_at=CASE WHEN $3::text IS NULL THEN now() ELSE NULL END WHERE owner=$1 AND run_id=$2",
        [store.owner, run.id, page.cursor],
      );
      await purgeReplay(store, [run.id]);
    }
    log.info("evidence.sweep", {
      scanned: page.rows.length,
      deleted: confirmed.size,
      complete: !page.cursor && confirmed.size === page.rows.length,
    });
    return confirmed.size;
  });
}
