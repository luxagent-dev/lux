BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- What each person agreed to get. No projects means every project. A deleted
-- project stays in the list, so the list never empties into "every project".
ALTER TABLE lux_alert_recipients ADD COLUMN IF NOT EXISTS project_ids uuid[]
  CHECK(cardinality(project_ids)>0);
ALTER TABLE lux_alert_recipients ADD COLUMN IF NOT EXISTS include_suspected boolean NOT NULL DEFAULT false;
INSERT INTO lux_migrations VALUES(86) ON CONFLICT DO NOTHING;
COMMIT;
