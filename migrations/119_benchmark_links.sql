BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- An automatic link uses the publication's own queue entry. If retention
-- removes the last publication, keep the operator's decision.
CREATE FUNCTION lux_detach_benchmark_pull() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE lux_benchmark_results SET pull_id=NULL,title=NULL,author=NULL
    WHERE pull_id=OLD.id AND finding_id IS NOT NULL;
  RETURN OLD;
END $$;
CREATE TRIGGER lux_detach_benchmark_pull BEFORE DELETE ON lux_outcome_pulls
  FOR EACH ROW WHEN (OLD.owner<>'__public_catalog__') EXECUTE FUNCTION lux_detach_benchmark_pull();

-- Reuse the budgeted worker for historical marks, including terminal pulls.
-- An old ETag could otherwise return 304 without the evidence.
UPDATE lux_outcome_pulls p SET lease=NULL,urgent=true,history_due=false,pull_etag=NULL,
       due_at=CASE WHEN p.attempts>0 THEN p.due_at ELSE least(p.due_at,now()) END
FROM lux_outcome_publications l JOIN lux_benchmark_runs m ON m.owner=l.owner AND m.run_id=l.discovery_run_id
JOIN lux_benchmark_results b ON b.run_id=m.run_id AND b.finding_id=l.finding_id
WHERE p.owner=l.owner AND p.id=l.pull_id AND p.github_id IS NOT NULL AND p.fix='lux'
  AND coalesce(p.current_repository,p.repository)=m.repository
  AND b.pull_id IS NULL AND b.result<>'false_positive';

INSERT INTO lux_migrations VALUES(119);
COMMIT;
