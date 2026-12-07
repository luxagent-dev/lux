-- Adds stop-cleanup history to ../cleaned-runs/seed.sql. Every tenth finished
-- run created a resource that was cleaned up and a provider vault that was
-- deleted. Three runs are stopping and two finished runs still have an
-- unfinished resource, so the health check has real work to find.
SET synchronous_commit = off;
UPDATE lux_records SET data=data||jsonb_build_object('apiVault',jsonb_build_object('operationId',gen_random_uuid(),'state','deleted'))
WHERE kind='run' AND data->>'state' IN ('completed','stopped','failed') AND sequence%10=0;
INSERT INTO lux_records(owner,kind,id,data)
SELECT owner,'resource',gen_random_uuid(),jsonb_build_object('runId',id::text,'state','complete')
FROM lux_records WHERE kind='run' AND sequence%10=0;
UPDATE lux_records SET data=data||jsonb_build_object('state','stopping','stoppingAt',data->>'createdAt')
WHERE kind='run' AND id IN (SELECT id FROM lux_records WHERE kind='run' AND data->>'state'='running' ORDER BY sequence LIMIT 3);
INSERT INTO lux_records(owner,kind,id,data)
SELECT owner,'resource',gen_random_uuid(),jsonb_build_object('runId',id::text,'state','pending')
FROM (SELECT owner,id FROM lux_records WHERE kind='run' AND data->>'state'='completed' ORDER BY sequence DESC LIMIT 2) r;
ANALYZE;
