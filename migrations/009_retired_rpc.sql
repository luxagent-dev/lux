BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
DELETE FROM lux_rpc r
USING lux_jobs j
WHERE r.run_id=j.run_id
  AND j.state='retired'
  AND r.state IN ('done','rejected');
INSERT INTO lux_migrations VALUES(9) ON CONFLICT DO NOTHING;
COMMIT;
