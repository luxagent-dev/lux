BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
ALTER TABLE lux_webhooks ADD COLUMN IF NOT EXISTS connected_actor text;
-- Personal connections were made in the connecting person's own account.
UPDATE lux_webhooks SET connected_actor=owner
WHERE oauth_managed=true AND kind IN ('slack','discord')
  AND owner NOT LIKE 'workspace:%' AND connected_actor IS NULL;
-- A company connection was saved in the same transaction as its audit entry,
-- so both have the same time. That entry names the administrator who made it.
-- A connection without exactly one such person stays empty and needs
-- reconnecting. Each command still checks what that person may do today.
UPDATE lux_webhooks w SET connected_actor=found.actor
FROM (
  SELECT c.id,min(a.actor) AS actor
  FROM lux_webhooks c JOIN lux_workspace_audit a
    ON a.owner=c.owner AND a.created_at=c.created_at
  WHERE c.oauth_managed=true AND c.kind IN ('slack','discord')
    AND c.owner LIKE 'workspace:%' AND c.connected_actor IS NULL
    AND a.outcome='succeeded' AND a.action='GET /unknown'
  GROUP BY c.id HAVING count(DISTINCT a.actor)=1
) found
WHERE w.id=found.id AND EXISTS(
  SELECT 1 FROM lux_workspace_members m WHERE m.owner=w.owner AND m.actor=found.actor);
INSERT INTO lux_migrations VALUES(92) ON CONFLICT DO NOTHING;
COMMIT;
