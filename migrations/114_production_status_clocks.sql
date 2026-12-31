BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- A deployment row retains only one status. Keep the clocks separately so
-- resolving an untimed status can expose the next unresolved ID, including
-- one observed by an older server's INSERT ... ON CONFLICT DO NOTHING.
LOCK TABLE lux_deployment_events IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE lux_production_status_clocks (
  rule_id uuid NOT NULL REFERENCES lux_deployment_rules ON DELETE CASCADE,
  status_id bigint NOT NULL,
  succeeded_at timestamptz,
  PRIMARY KEY(rule_id,status_id)
);
CREATE INDEX lux_untimed_production_status ON lux_production_status_clocks(rule_id,status_id)
  WHERE succeeded_at IS NULL;

INSERT INTO lux_production_status_clocks
SELECT rule_id,status_id,max(succeeded_at) FROM (
  SELECT e.rule_id,e.status_id,e.production_success_at AS succeeded_at
  FROM lux_deployment_events e JOIN lux_deployment_rules r ON r.id=e.rule_id
  WHERE r.environment='production'
  UNION ALL
  SELECT id,latest_untimed_id,NULL FROM lux_deployment_rules WHERE latest_untimed_id IS NOT NULL
  UNION ALL
  SELECT id,latest_timed_id,latest_timed_at FROM lux_deployment_rules WHERE latest_timed_id IS NOT NULL
) observations GROUP BY rule_id,status_id;

UPDATE lux_deployment_rules r SET latest_untimed_id=(
  SELECT max(status_id) FROM lux_production_status_clocks WHERE rule_id=r.id AND succeeded_at IS NULL
) WHERE latest_untimed_id IS NOT NULL;

CREATE OR REPLACE FUNCTION lux_record_production_status() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM lux_deployment_rules WHERE id=NEW.rule_id AND environment='production' FOR UPDATE;
  IF NOT FOUND THEN RETURN NEW; END IF;

  INSERT INTO lux_production_status_clocks AS c(rule_id,status_id,succeeded_at)
  VALUES(NEW.rule_id,NEW.status_id,NEW.production_success_at)
  ON CONFLICT(rule_id,status_id) DO UPDATE SET succeeded_at=greatest(c.succeeded_at,excluded.succeeded_at)
  RETURNING succeeded_at INTO NEW.production_success_at;

  UPDATE lux_deployment_rules SET
    highest_status_id=greatest(highest_status_id,NEW.status_id),
    latest_untimed_id=(SELECT max(status_id) FROM lux_production_status_clocks
      WHERE rule_id=NEW.rule_id AND succeeded_at IS NULL),
    latest_timed_at=greatest(latest_timed_at,NEW.production_success_at),
    latest_timed_id=CASE
      WHEN NEW.production_success_at IS NOT NULL AND (latest_timed_at IS NULL OR
        (NEW.production_success_at,NEW.status_id)>(latest_timed_at,latest_timed_id))
      THEN NEW.status_id ELSE latest_timed_id END
  WHERE id=NEW.rule_id;
  RETURN NEW;
END;
$$;

INSERT INTO lux_migrations VALUES(114);
COMMIT;
