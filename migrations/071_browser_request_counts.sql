BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- Hosted browser calls are capped per browser session. The count lived in the
-- run record, so every call rewrote the whole run and its index entries. This
-- narrow row holds only the count for the current session attempt.
CREATE TABLE IF NOT EXISTS lux_browser_requests (
  owner text NOT NULL,
  run_id uuid NOT NULL,
  record_kind text GENERATED ALWAYS AS ('run'::text) STORED,
  attempt uuid NOT NULL,
  count integer NOT NULL CHECK(count BETWEEN 1 AND 10000),
  PRIMARY KEY(owner,run_id),
  FOREIGN KEY(owner,record_kind,run_id) REFERENCES lux_records(owner,kind,id) ON DELETE CASCADE
);
INSERT INTO lux_migrations VALUES(71) ON CONFLICT DO NOTHING;
COMMIT;
