BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- Keep the index apart from snapshots. Numbering an old run need not rewrite
-- its data, and a client saving a new snapshot cannot change its number.
CREATE TABLE IF NOT EXISTS lux_page_numbers (
  owner text NOT NULL,
  kind text NOT NULL,
  id uuid NOT NULL,
  number integer NOT NULL CHECK (number > 0),
  PRIMARY KEY(owner,kind,id),
  UNIQUE(owner,kind,number)
);
CREATE TABLE IF NOT EXISTS lux_page_counters (
  owner text NOT NULL,
  kind text NOT NULL,
  last_number integer NOT NULL,
  PRIMARY KEY(owner,kind)
);
CREATE OR REPLACE FUNCTION lux_number_page() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  category text;
  assigned integer;
BEGIN
  IF TG_TABLE_NAME = 'lux_preview_checks' THEN category := 'check';
    ELSE category := COALESCE(NEW.kind, OLD.kind); END IF;
  IF TG_OP = 'DELETE' THEN
    DELETE FROM lux_page_numbers WHERE owner=OLD.owner AND kind=category AND id=OLD.id;
    RETURN OLD;
  END IF;
  INSERT INTO lux_page_counters AS c VALUES(NEW.owner,category,1)
    ON CONFLICT(owner,kind) DO UPDATE SET last_number=c.last_number+1
    RETURNING last_number INTO assigned;
  INSERT INTO lux_page_numbers VALUES(NEW.owner,category,NEW.id,assigned);
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS lux_record_page_created ON lux_records;
CREATE TRIGGER lux_record_page_created AFTER INSERT ON lux_records
  FOR EACH ROW WHEN (NEW.kind IN ('agent','project','run')) EXECUTE FUNCTION lux_number_page();
DROP TRIGGER IF EXISTS lux_record_page_deleted ON lux_records;
CREATE TRIGGER lux_record_page_deleted AFTER DELETE ON lux_records
  FOR EACH ROW WHEN (OLD.kind IN ('agent','project','run')) EXECUTE FUNCTION lux_number_page();
DROP TRIGGER IF EXISTS lux_check_page ON lux_preview_checks;
CREATE TRIGGER lux_check_page AFTER INSERT OR DELETE ON lux_preview_checks
  FOR EACH ROW EXECUTE FUNCTION lux_number_page();

INSERT INTO lux_page_numbers
  SELECT owner,kind,id,row_number() OVER (PARTITION BY owner,kind ORDER BY data->>'createdAt',sequence)
  FROM lux_records WHERE kind IN ('agent','project','run')
  ON CONFLICT DO NOTHING;
INSERT INTO lux_page_numbers
  SELECT owner,'check',id,row_number() OVER (PARTITION BY owner ORDER BY created_at,id)
  FROM lux_preview_checks ON CONFLICT DO NOTHING;
INSERT INTO lux_page_counters
  SELECT owner,kind,max(number) FROM lux_page_numbers GROUP BY owner,kind
  ON CONFLICT DO NOTHING;
INSERT INTO lux_migrations(version) VALUES(93) ON CONFLICT DO NOTHING;
COMMIT;
