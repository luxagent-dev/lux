BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- A previous server can still receive successes after the migration commits.
-- Observe even an INSERT that will hit ON CONFLICT DO NOTHING: a new status
-- on a reused deployment can invalidate the revision without starting a run.
CREATE FUNCTION lux_record_production_status() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- A replay from a server that omitted the timestamp does not make an
  -- already observed status newer than a later timed success.
  IF NEW.production_success_at IS NULL AND EXISTS (
    SELECT 1 FROM lux_deployment_events WHERE rule_id=NEW.rule_id
      AND status_id=NEW.status_id AND production_success_at IS NOT NULL
  ) THEN
    RETURN NEW;
  END IF;
  UPDATE lux_deployment_rules SET
    highest_status_id=greatest(highest_status_id,NEW.status_id),
    latest_untimed_id=greatest(latest_untimed_id,
      CASE WHEN NEW.production_success_at IS NULL THEN NEW.status_id END),
    latest_timed_at=greatest(latest_timed_at,NEW.production_success_at),
    latest_timed_id=CASE
      WHEN NEW.production_success_at IS NOT NULL AND (latest_timed_at IS NULL OR
        (NEW.production_success_at,NEW.status_id)>(latest_timed_at,latest_timed_id))
      THEN NEW.status_id ELSE latest_timed_id END
  WHERE id=NEW.rule_id AND environment='production';
  RETURN NEW;
END;
$$;
CREATE TRIGGER lux_production_status_observed
  BEFORE INSERT OR UPDATE OF status_id,production_success_at ON lux_deployment_events
  FOR EACH ROW EXECUTE FUNCTION lux_record_production_status();

-- Recover writes made since 112. Preserve maxima from statuses that have
-- already been superseded on their deployment row.
WITH timed AS (
  SELECT DISTINCT ON (rule_id) rule_id,production_success_at,status_id
  FROM lux_deployment_events WHERE production_success_at IS NOT NULL
  ORDER BY rule_id,production_success_at DESC,status_id DESC
), observed AS (
  SELECT rule_id,max(status_id) AS highest,
    max(status_id) FILTER (WHERE production_success_at IS NULL) AS untimed
  FROM lux_deployment_events GROUP BY rule_id
)
UPDATE lux_deployment_rules r SET
  highest_status_id=greatest(r.highest_status_id,o.highest),
  latest_untimed_id=greatest(r.latest_untimed_id,o.untimed),
  latest_timed_at=greatest(r.latest_timed_at,t.production_success_at),
  latest_timed_id=CASE WHEN r.latest_timed_at IS NULL OR
    (t.production_success_at,t.status_id)>(r.latest_timed_at,r.latest_timed_id)
    THEN t.status_id ELSE r.latest_timed_id END
FROM observed o LEFT JOIN timed t USING(rule_id)
WHERE r.id=o.rule_id AND r.environment='production';

INSERT INTO lux_migrations VALUES(113);
COMMIT;
