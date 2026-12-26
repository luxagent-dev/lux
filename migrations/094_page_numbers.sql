BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- Keep the index apart from snapshots. Numbering an old run need not rewrite
-- its data, and a client saving a new snapshot cannot change its number.
CREATE TABLE IF NOT EXISTS lux_page_numbers (
  owner text NOT NULL,
  kind text NOT NULL,
  id uuid NOT NULL,
  number integer NOT NULL CHECK (number > 0)
);
CREATE TABLE IF NOT EXISTS lux_page_counters (
  owner text NOT NULL,
  kind text NOT NULL,
  last_number integer NOT NULL,
  PRIMARY KEY(owner,kind)
);
-- A closed account can still have records and shared links. Keep its
-- counters even if the last numbered record is removed.
CREATE OR REPLACE FUNCTION lux_number_page() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  category text;
  assigned integer;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    IF TG_TABLE_NAME='lux_preview_checks' THEN category := 'check';
    ELSE category := OLD.kind; END IF;
    DELETE FROM lux_page_numbers WHERE owner=OLD.owner AND kind=category AND id=OLD.id;
    IF TG_OP='DELETE' THEN RETURN NULL; END IF;
  END IF;
  IF TG_TABLE_NAME='lux_preview_checks' THEN category := 'check';
  ELSE category := NEW.kind; END IF;
  IF TG_TABLE_NAME='lux_records' AND category NOT IN ('project','agent','run') THEN RETURN NULL; END IF;

  -- Moves follow the lock order of record inserts. A new preview only
  -- needs its check counter and may already hold the deployment rule.
  -- Never create a check and a record in the same transaction without the workspace lock.
  IF TG_OP='UPDATE' THEN
    INSERT INTO lux_state_revisions(owner) VALUES(NEW.owner) ON CONFLICT DO NOTHING;
    PERFORM 1 FROM lux_state_revisions WHERE owner=NEW.owner FOR UPDATE;
  END IF;
  INSERT INTO lux_page_counters AS c VALUES(NEW.owner,category,1)
    ON CONFLICT(owner,kind) DO UPDATE SET last_number=c.last_number+1
    RETURNING last_number INTO assigned;
  INSERT INTO lux_page_numbers VALUES(NEW.owner,category,NEW.id,assigned);
  RETURN NEW;
END;
$$;
-- Read snapshots without blocking writers. Build the indexes in bulk.
INSERT INTO lux_page_numbers
  SELECT owner,kind,id,row_number() OVER (PARTITION BY owner,kind ORDER BY data->>'createdAt',sequence)
  FROM lux_records WHERE kind IN ('agent','project','run')
  AND NOT EXISTS (SELECT 1 FROM lux_page_counters);
INSERT INTO lux_page_numbers
  SELECT owner,'check',id,row_number() OVER (PARTITION BY owner ORDER BY created_at,id)
  FROM lux_preview_checks WHERE NOT EXISTS (SELECT 1 FROM lux_page_counters);
CREATE UNIQUE INDEX IF NOT EXISTS lux_page_id ON lux_page_numbers(owner,kind,id);
CREATE UNIQUE INDEX IF NOT EXISTS lux_page_number ON lux_page_numbers(owner,kind,number);
INSERT INTO lux_page_counters
  SELECT owner,kind,max(number) FROM lux_page_numbers GROUP BY owner,kind
  ON CONFLICT DO NOTHING;

ANALYZE lux_page_numbers;
ANALYZE lux_page_counters;

-- A merge on just owner and kind compares every run in a workspace with
-- every other run. Use the complete key for the reconciliation below.
SET LOCAL enable_mergejoin = off;

-- Finish any writes that raced the scans before handing off to the triggers.
-- A deletion never releases a number that may have been shared in a link.
-- A preview may hold the checks table and still need to write a run.
-- Roll back both lock requests together to give that writer a turn.
DO $lock_pages$
DECLARE
  previous_timeout text := current_setting('lock_timeout');
  deadline timestamptz := clock_timestamp() + interval '5 seconds';
  remaining_ms integer;
BEGIN
  LOOP
    -- Each table may take the full timeout. Leave time for both and the pause.
    remaining_ms := floor(1000 * extract(epoch FROM deadline - clock_timestamp()));
    IF remaining_ms <= 200 THEN
      RAISE EXCEPTION 'Page numbering could not lock records and preview checks within 5 seconds'
        USING ERRCODE = '55P03';
    END IF;
    PERFORM set_config('lock_timeout', least(500, remaining_ms / 2)::text, true);
    BEGIN
      LOCK TABLE lux_records, lux_preview_checks IN SHARE ROW EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
      PERFORM pg_sleep(least(0.2, greatest(0, extract(epoch FROM deadline - clock_timestamp()))));
    END;
  END LOOP;
  PERFORM set_config('lock_timeout', previous_timeout, true);
END;
$lock_pages$;
DELETE FROM lux_page_numbers n WHERE n.kind <> 'check' AND NOT EXISTS (
  SELECT FROM lux_records r WHERE (r.owner,r.kind,r.id)=(n.owner,n.kind,n.id));
DELETE FROM lux_page_numbers n WHERE n.kind = 'check' AND NOT EXISTS (
  SELECT FROM lux_preview_checks r WHERE (r.owner,r.id)=(n.owner,n.id));
WITH missing AS (
  SELECT r.owner,r.kind,r.id,row_number() OVER (PARTITION BY r.owner,r.kind ORDER BY r.sequence) AS offset_number
  FROM lux_records r WHERE r.kind IN ('agent','project','run')
    AND NOT EXISTS (SELECT FROM lux_page_numbers n WHERE (n.owner,n.kind,n.id)=(r.owner,r.kind,r.id))
  UNION ALL
  SELECT r.owner,'check',r.id,row_number() OVER (PARTITION BY r.owner ORDER BY r.created_at,r.id)
  FROM lux_preview_checks r WHERE NOT EXISTS (
    SELECT FROM lux_page_numbers n WHERE (n.owner,n.kind,n.id)=(r.owner,'check',r.id))
), added AS (
  INSERT INTO lux_page_numbers
    SELECT m.owner,m.kind,m.id,COALESCE(c.last_number,0)+m.offset_number
    FROM missing m LEFT JOIN lux_page_counters c USING(owner,kind)
    RETURNING owner,kind,number
)
INSERT INTO lux_page_counters
  SELECT owner,kind,max(number) FROM added GROUP BY owner,kind
  ON CONFLICT(owner,kind) DO UPDATE SET last_number=excluded.last_number;

SET LOCAL enable_mergejoin TO DEFAULT;

-- PostgreSQL orders triggers by name. Run after lux_state_record_insert,
-- so writers creating different kinds take their locks in the same order.
CREATE OR REPLACE TRIGGER lux_workspace_page_created AFTER INSERT ON lux_records
  FOR EACH ROW WHEN (NEW.kind IN ('agent','project','run')) EXECUTE FUNCTION lux_number_page();
CREATE OR REPLACE TRIGGER lux_workspace_page_deleted AFTER DELETE ON lux_records
  FOR EACH ROW WHEN (OLD.kind IN ('agent','project','run')) EXECUTE FUNCTION lux_number_page();
CREATE OR REPLACE TRIGGER lux_workspace_page_moved AFTER UPDATE OF owner,kind,id ON lux_records
  FOR EACH ROW WHEN ((OLD.owner,OLD.kind,OLD.id) IS DISTINCT FROM (NEW.owner,NEW.kind,NEW.id))
  EXECUTE FUNCTION lux_number_page();
CREATE OR REPLACE TRIGGER lux_check_page AFTER INSERT OR DELETE ON lux_preview_checks
  FOR EACH ROW EXECUTE FUNCTION lux_number_page();
CREATE OR REPLACE TRIGGER lux_check_page_moved AFTER UPDATE OF owner,id ON lux_preview_checks
  FOR EACH ROW WHEN ((OLD.owner,OLD.id) IS DISTINCT FROM (NEW.owner,NEW.id))
  EXECUTE FUNCTION lux_number_page();

INSERT INTO lux_migrations(version) VALUES(94) ON CONFLICT DO NOTHING;
COMMIT;
