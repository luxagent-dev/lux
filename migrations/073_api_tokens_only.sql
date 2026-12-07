BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- Saved API tokens are now the only target token. Projects and tool
-- connections no longer name an environment variable credential, so remove
-- those names and the secrets they pointed to. Logins, API tokens and
-- software credentials stay.
DELETE FROM lux_secrets
WHERE name <> 'login'
  AND name NOT LIKE 'api:%'
  AND name NOT LIKE 'LUX\_TARGET\_SOFTWARE\_%';
UPDATE lux_records
SET data = (data - 'credentialEnv') || jsonb_build_object('mcps', (
  SELECT COALESCE(jsonb_agg(connection - 'credentialEnv' ORDER BY position), '[]'::jsonb)
  FROM jsonb_array_elements(data->'mcps') WITH ORDINALITY AS item(connection, position)
))
WHERE kind = 'project' AND jsonb_typeof(data->'mcps') = 'array'
  AND (data ? 'credentialEnv' OR jsonb_path_exists(data, '$.mcps[*].credentialEnv'));
UPDATE lux_records
SET data = data - 'credentialEnv'
WHERE kind = 'project' AND data ? 'credentialEnv';
INSERT INTO lux_migrations VALUES(73) ON CONFLICT DO NOTHING;
COMMIT;
