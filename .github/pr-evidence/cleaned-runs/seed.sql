-- Synthetic history for measuring one cron tick. Shapes match production rows;
-- the counts are illustrative, not production figures.
-- 40 accounts, 30,000 finished runs over 400 days, 12 events per run, evidence
-- and replay rows only inside the 30-day retention window, 30 live runs,
-- 400 agents, 200 projects, 15,000 findings.
SET synchronous_commit = off;
CREATE TEMP TABLE seed_runs AS
SELECT 'acct-'||(n%40) AS owner, gen_random_uuid() AS id,
  now() - (n % 400) * interval '1 day' - (n % 1440) * interval '1 minute' AS finished,
  n
FROM generate_series(1,30000) n;
INSERT INTO lux_records(owner,kind,id,data)
SELECT owner,'run',id,jsonb_build_object(
  'id',id,'state',(ARRAY['completed','stopped','failed'])[1+n%3],
  'createdAt',to_char((finished-interval '20 minutes') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'updatedAt',to_char(finished AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'completedAt',to_char(finished AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'execution','fly','snapshot',jsonb_build_object('agent',jsonb_build_object('mode','tools','task',repeat('Check the signup flow. ',20))),
  'summary',repeat('The run finished and recorded its findings. ',8))
FROM seed_runs;
INSERT INTO lux_records(owner,kind,id,data)
SELECT r.owner,'event',gen_random_uuid(),jsonb_build_object('runId',r.id,'message',repeat('Opened the page and checked the form. ',4),'at',r.finished)
FROM seed_runs r, generate_series(1,12);
INSERT INTO lux_records(owner,kind,id,data)
SELECT r.owner,'evidence',gen_random_uuid(),jsonb_build_object('runId',r.id,'kind','screenshot','blob',jsonb_build_object('key','evidence/x/'||r.id||'/'||g||'.json','hash',md5(r.id::text||g)))
FROM seed_runs r, generate_series(1,4) g WHERE r.finished > now()-interval '29 days';
INSERT INTO lux_records(owner,kind,id,data)
SELECT r.owner,'finding',gen_random_uuid(),jsonb_build_object('runId',r.id,'projectId',gen_random_uuid(),'title','Form accepts an empty email','surface','web')
FROM seed_runs r WHERE r.n%2=0;
INSERT INTO lux_calls(owner,run_id,phase,call_id,state,result)
SELECT r.owner,r.id,'tools','call-'||g,'done','{}' FROM seed_runs r, generate_series(1,5) g WHERE r.finished > now()-interval '29 days';
-- Steady state: every expired run was already swept and its replay data purged.
INSERT INTO lux_evidence_sweeps(owner,run_id,completed_at)
SELECT owner,id,now() FROM seed_runs WHERE finished <= now()-interval '30 days';
-- Live work, agents and projects.
INSERT INTO lux_records(owner,kind,id,data)
SELECT 'acct-'||(n%40),'run',gen_random_uuid(),jsonb_build_object('state','running','execution','fly','createdAt',to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'snapshot',jsonb_build_object('agent',jsonb_build_object('mode','tools')))
FROM generate_series(1,30) n;
INSERT INTO lux_records(owner,kind,id,data)
SELECT 'acct-'||(n%40),'agent',gen_random_uuid(),jsonb_build_object('name','Agent '||n,'intervalMinutes',CASE WHEN n%4=0 THEN 60 ELSE 0 END,'nextRunAt',(extract(epoch FROM now()+interval '1 day')*1000)::bigint)
FROM generate_series(1,400) n;
INSERT INTO lux_records(owner,kind,id,data)
SELECT 'acct-'||(n%40),'project',gen_random_uuid(),jsonb_build_object('name','Project '||n)
FROM generate_series(1,200) n;
ANALYZE;
