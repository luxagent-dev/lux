BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- Short names for addresses: every workspace gets a unique name (northwind)
-- and every finding a code (NOR-12) that counts up within its workspace.
-- The database assigns both, so a version of Lux from before this migration
-- also numbers what it saves, during a release and after a rollback.

-- Every name a workspace has ever had. A name is never given to another
-- workspace, so a link with an earlier name keeps working.
CREATE TABLE IF NOT EXISTS lux_workspace_slugs (
  slug text PRIMARY KEY CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) BETWEEN 2 AND 40),
  owner text NOT NULL,
  current boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS lux_workspace_slug_current ON lux_workspace_slugs(owner) WHERE current;
CREATE INDEX IF NOT EXISTS lux_workspace_slug_owner ON lux_workspace_slugs(owner);
-- The key and the last number used. Kept when findings are deleted, so a
-- number never returns.
CREATE TABLE IF NOT EXISTS lux_finding_counters (
  owner text PRIMARY KEY,
  key text NOT NULL CHECK (key ~ '^[A-Z]{2,5}$'),
  last_number integer NOT NULL CHECK (last_number > 0)
);

-- Lowercase text with accents removed: "Café Łódź" becomes "cafe lodz".
CREATE OR REPLACE FUNCTION lux_plain_name(value text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF getdatabaseencoding() = 'UTF8' THEN
    value := translate(regexp_replace(normalize(value, NFKD), '[\u0300-\u036f''’]', '', 'g'),
      'ßøØłŁđĐðÐþÞıæÆœŒ', 'soollddddttiaaoo');
  END IF;
  RETURN lower(value);
END;
$$;
-- Names no workspace may take: every public path, and paths Lux may need.
CREATE OR REPLACE FUNCTION lux_reserved_slug(value text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT value = ANY(string_to_array(
    '404 500 about abuse accept access account accounts accuracy activity admin agent agents alert alert-emails alerts '
    'analytics android api app apps approvals approve assets audit auth billing blog book brand bugs callback careers case-studies '
    'cdn changelog chat check checks cli community company compare connect connections connectors console contact content cookies '
    'cost costs customers dashboard data de delete demo deployments design design-thumbnails desktop dev developers docs documentation download '
    'downloads edit embed en enterprise error es events evidence example examples explore faq favicon features feed feedback file '
    'files finding finding-invite findings fix fixes forum fr go graphql guide guides health help home homepage hooks icons image '
    'images import inbox index info install integrations invite invites invoice invoices ios issue issues ja jobs join landing learn '
    'legal library license link links llms login logout logo logs lux luxagent luxagent-dev mail manifest markdown marketplace mcp me '
    'media member members metrics mobile model-providers models monitoring new new-workspace news notifications oauth official '
    'onboarding open openapi operator orders organization organizations overview owner partners password payment payments personal '
    'plan plans playground policies policy preview previews press pricing privacy product products profile project projects public '
    'pull quickstart redirect referrals register release releases replay report reports request requests reset reset-password '
    'resources review reviews roadmap robots root rss run runs saml sandbox schedule schedules scim search security self-hosted '
    'server service service-accounts services session sessions settings setup share shared shop sign-in sign-out sign-up signed-out '
    'signin signout signup site sitemap skills slack software solutions sso start static status store stripe studio subscribe '
    'subscription support swarm system team teams terms test tests token tokens tools trace traces trust undefined null unsubscribe '
    'update updates upgrade upload uploads usage use-cases user users v1 v2 v3 verify version versions video videos web webhook '
    'webhooks welcome well-known why widget workflow workflows workspace workspaces www zh', ' '));
$$;
-- Gives a workspace a name made from the given text and makes it the current
-- one. A name the workspace had before is used again.
CREATE OR REPLACE FUNCTION lux_claim_workspace_slug(account text, title text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  base text := trim(BOTH '-' FROM left(trim(BOTH '-' FROM regexp_replace(lux_plain_name(title), '[^a-z0-9]+', '-', 'g')), 30));
  candidate text;
  holder text;
  attempt integer := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('lux-workspace-slug:' || account, 0));
  -- Nothing readable is left, or the name is an email address.
  IF base = '' OR title ~ '\S@\S+\.\S' THEN
    base := 'team';
    attempt := 50;
  ELSIF length(base) = 1 THEN
    base := base || '-team';
  END IF;
  LOOP
    attempt := attempt + 1;
    candidate := CASE WHEN attempt = 1 THEN base WHEN attempt <= 50 THEN base || '-' || attempt
      ELSE base || '-' || left(gen_random_uuid()::text, 6) END;
    CONTINUE WHEN lux_reserved_slug(candidate);
    INSERT INTO lux_workspace_slugs(slug, owner) VALUES(candidate, account) ON CONFLICT DO NOTHING;
    SELECT s.owner INTO holder FROM lux_workspace_slugs s WHERE s.slug = candidate;
    EXIT WHEN holder = account;
  END LOOP;
  UPDATE lux_workspace_slugs s SET current = false WHERE s.owner = account AND s.current AND s.slug <> candidate;
  UPDATE lux_workspace_slugs s SET current = true WHERE s.slug = candidate AND NOT s.current;
  RETURN candidate;
END;
$$;
-- The current name of any workspace, assigned on first use. A personal
-- workspace gets a random one, because its owner's name or email address must
-- not appear in an address.
CREATE OR REPLACE FUNCTION lux_workspace_slug(account text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  found_slug text;
  title text;
BEGIN
  SELECT s.slug INTO found_slug FROM lux_workspace_slugs s WHERE s.owner = account AND s.current;
  IF found_slug IS NOT NULL THEN RETURN found_slug; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('lux-workspace-slug:' || account, 0));
  SELECT s.slug INTO found_slug FROM lux_workspace_slugs s WHERE s.owner = account AND s.current;
  IF found_slug IS NOT NULL THEN RETURN found_slug; END IF;
  SELECT w.name INTO title FROM lux_workspaces w WHERE w.owner = account;
  RETURN lux_claim_workspace_slug(account, COALESCE(title, 'personal-' || left(gen_random_uuid()::text, 6)));
END;
$$;
CREATE OR REPLACE FUNCTION lux_name_workspace() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM lux_claim_workspace_slug(NEW.owner, NEW.name);
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS lux_workspace_named ON lux_workspaces;
CREATE TRIGGER lux_workspace_named AFTER INSERT ON lux_workspaces
  FOR EACH ROW EXECUTE FUNCTION lux_name_workspace();
DROP TRIGGER IF EXISTS lux_workspace_renamed ON lux_workspaces;
CREATE TRIGGER lux_workspace_renamed AFTER UPDATE OF name ON lux_workspaces
  FOR EACH ROW WHEN (NEW.name IS DISTINCT FROM OLD.name) EXECUTE FUNCTION lux_name_workspace();

-- The letters before the number: Northwind gives NOR. When three letters would
-- read badly the first two are used, and a name without two Latin letters
-- gives LUX.
CREATE OR REPLACE FUNCTION lux_finding_key(account text) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE letters text;
BEGIN
  SELECT upper(regexp_replace(lux_plain_name(COALESCE(
    (SELECT w.name FROM lux_workspaces w WHERE w.owner = account), 'Personal')), '[^a-z]', '', 'g')) INTO letters;
  letters := left(letters, CASE WHEN left(letters, 3) = ANY(string_to_array(
    'ASS COK CUM CUN DIK FAG FUC FUK JAP KKK NAZ NIG PIS SEX TIT WTF', ' ')) THEN 2 ELSE 3 END);
  RETURN CASE WHEN length(letters) < 2 THEN 'LUX' ELSE letters END;
END;
$$;
-- The counter row stays locked until the finding is saved or rolled back, so
-- simultaneous findings wait for each other and never share or skip a number.
CREATE OR REPLACE FUNCTION lux_number_finding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE code text;
BEGIN
  UPDATE lux_finding_counters c SET last_number = c.last_number + 1
    WHERE c.owner = NEW.owner RETURNING c.key || '-' || c.last_number INTO code;
  IF code IS NULL THEN
    INSERT INTO lux_finding_counters AS c (owner, key, last_number) VALUES(NEW.owner, lux_finding_key(NEW.owner), 1)
      ON CONFLICT(owner) DO UPDATE SET last_number = c.last_number + 1
      RETURNING c.key || '-' || c.last_number INTO code;
  END IF;
  NEW.data := NEW.data || jsonb_build_object('code', code);
  RETURN NEW;
END;
$$;
-- Creating the trigger also stops new findings until this migration commits,
-- so the numbering below misses none.
DROP TRIGGER IF EXISTS lux_finding_number ON lux_records;
CREATE TRIGGER lux_finding_number BEFORE INSERT ON lux_records
  FOR EACH ROW WHEN (NEW.kind = 'finding') EXECUTE FUNCTION lux_number_finding();

DO $$
DECLARE workspace record;
BEGIN
  FOR workspace IN SELECT owner, name FROM lux_workspaces WHERE deleted_at IS NULL ORDER BY created_at, owner LOOP
    PERFORM lux_claim_workspace_slug(workspace.owner, workspace.name);
  END LOOP;
END;
$$;
-- Number the findings that exist, oldest first in each workspace.
INSERT INTO lux_finding_counters(owner, key, last_number)
  SELECT owner, lux_finding_key(owner), count(*) FROM lux_records WHERE kind = 'finding' GROUP BY owner
  ON CONFLICT DO NOTHING;
-- One revision change per workspace is enough to make clients reload.
ALTER TABLE lux_records DISABLE TRIGGER lux_state_record_update;
UPDATE lux_records r SET data = r.data || jsonb_build_object('code', c.key || '-' || n.number)
  FROM (SELECT owner, id, row_number() OVER (PARTITION BY owner ORDER BY data->>'createdAt', sequence) AS number
    FROM lux_records WHERE kind = 'finding') n
  JOIN lux_finding_counters c USING(owner)
  WHERE r.owner = n.owner AND r.kind = 'finding' AND r.id = n.id AND NOT (r.data ? 'code');
ALTER TABLE lux_records ENABLE TRIGGER lux_state_record_update;
INSERT INTO lux_state_revisions(owner, revision) SELECT owner, 1 FROM lux_finding_counters
  ON CONFLICT(owner) DO UPDATE SET revision = lux_state_revisions.revision + 1;
CREATE UNIQUE INDEX IF NOT EXISTS lux_findings_code ON lux_records(owner, (data->>'code')) WHERE kind = 'finding';
INSERT INTO lux_migrations(version) VALUES(91) ON CONFLICT DO NOTHING;
COMMIT;
