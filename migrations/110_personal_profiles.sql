BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE lux_personal_profiles (
  owner text PRIMARY KEY,
  name text NOT NULL,
  photo text
);
INSERT INTO lux_migrations VALUES(110);
COMMIT;
