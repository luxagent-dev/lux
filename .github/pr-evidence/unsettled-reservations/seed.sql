-- Adds worker and billing history to ../cleaned-runs/seed.sql: every finished
-- run has a retired worker job, a settled minute reservation and a settled
-- prepaid reservation. Nothing is waiting to settle, as in steady state.
SET synchronous_commit = off;
INSERT INTO lux_prepaid_accounts(owner) SELECT DISTINCT owner FROM lux_records;
INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,state,attempt_id,created_at,started_at,expires_at,compute_stopped_at)
SELECT id,owner,'','','retired',gen_random_uuid(),now()-interval '1 day',now()-interval '1 day',now()-interval '1 day',now()-interval '1 day'
FROM lux_records WHERE kind='run' AND data->>'state' IN ('completed','stopped','failed');
INSERT INTO lux_reservations(attempt_id,run_id,owner,month,reserved_minutes,charged_minutes,settled_at)
SELECT attempt_id,run_id,owner,date_trunc('month',now())::date,40,20,now()-interval '1 day' FROM lux_jobs;
INSERT INTO lux_prepaid_reservations(run_id,owner,reserved_usd_micros,charged_usd_micros,settled_at)
SELECT run_id,owner,500000,250000,now()-interval '1 day' FROM lux_jobs;
ANALYZE;
