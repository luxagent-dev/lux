import type { Records } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
import { evidenceExpired } from "./evidence-retention.ts";

type Row<K extends keyof Records> = {
  id: string;
  createdAt: string;
  data: Records[K] | null;
};

/**
 * A run's activity and evidence for an update of a page that already holds the
 * records saved before `after`. Every record is listed, so the update can say
 * which ones the run has. Older ones hold only their ID and time, unless
 * displayActivity or buildRunDiagnostics needs more of them.
 */
export async function runRecordsSince(
  store: PostgresStore,
  runId: string,
  after: string,
): Promise<{ events: Records["event"][]; evidence: Records["evidence"][] }> {
  const values = [store.owner, runId, after];
  const [events, evidence, expired] = await Promise.all([
    // An older action still says which evidence it already shows.
    store.query(
      `SELECT id,data->>'createdAt' AS "createdAt",
         CASE WHEN (data->>'createdAt') COLLATE "C">=$3 THEN data
           WHEN data->'details'->>'tool' IN ('browser','http_request') THEN jsonb_build_object(
             'id',id,'runId',$2::text,'createdAt',data->'createdAt','message','',
             'details',jsonb_strip_nulls(jsonb_build_object('tool',data->'details'->'tool','evidenceIds',data->'details'->'evidenceIds')))
         END AS data
       FROM lux_records WHERE owner=$1 AND kind='event' AND data->>'runId'=$2
       ORDER BY sequence`,
      values,
    ),
    // Older evidence matters only when a new activity entry names it, or as the
    // first session, the start of the verification, or a step that failed at
    // some point.
    store.query(
      `WITH saved AS MATERIALIZED (
         SELECT id,sequence,data->>'createdAt' AS created,
           data->>'kind' AS kind,
           data->>'phase'='verify' AS verify,
           data->'trace'->>'type'='session' AS session,
           data->'trace'->>'status'='failed' AS failed,
           data->'trace'->>'spanId' AS span
         FROM lux_records WHERE owner=$1 AND kind='evidence' AND data->>'runId'=$2
       ), needed AS MATERIALIZED (
         SELECT id FROM saved
         WHERE created COLLATE "C">=$3
           OR sequence=(SELECT min(sequence) FROM saved WHERE session)
           OR sequence=(SELECT min(sequence) FROM saved WHERE verify)
           OR span IN (SELECT span FROM saved WHERE failed)
           OR id::text IN (SELECT jsonb_path_query(data,'$.details.evidenceIds[*]')#>>'{}'
             FROM lux_records WHERE owner=$1 AND kind='event' AND data->>'runId'=$2
               AND (data->>'createdAt') COLLATE "C">=$3)
       )
       SELECT s.id,s.created AS "createdAt",s.kind,r.data FROM saved s
       LEFT JOIN (SELECT id,data FROM lux_records WHERE owner=$1 AND kind='evidence'
         AND id=ANY(ARRAY(SELECT id FROM needed))) r USING(id)
       ORDER BY s.sequence`,
      values,
    ),
    evidenceExpired(store, runId),
  ]);
  return {
    events: (events.rows as Row<"event">[]).map(
      ({ id, createdAt, data }) =>
        data ?? { id, runId, createdAt, message: "" },
    ),
    evidence: expired
      ? []
      : (
          evidence.rows as (Row<"evidence"> & {
            kind: Records["evidence"]["kind"];
          })[]
        ).map(
          ({ id, createdAt, kind, data }) =>
            data ?? {
              id,
              runId,
              createdAt,
              phase: "explore",
              kind,
              contextId: runId,
              action: {},
              observation: {},
            },
        ),
  };
}
