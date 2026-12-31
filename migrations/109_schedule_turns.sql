BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- Only owners with pending work need a place in the next round. Anchor
-- their turn to the back of the queue so no history survives the waits.
CREATE TABLE lux_schedule_turns (
  owner text PRIMARY KEY,
  agent_id uuid NOT NULL,
  taken_at bigint NOT NULL,
  FOREIGN KEY(owner,agent_id) REFERENCES lux_schedule_waits(owner,agent_id) ON DELETE CASCADE
);

INSERT INTO lux_migrations(version) VALUES(109);
COMMIT;
