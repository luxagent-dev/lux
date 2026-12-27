BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- Add results to the names reserved in 091. Leave current names and aliases alone.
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
    'resources results review reviews roadmap robots root rss run runs saml sandbox schedule schedules scim search security self-hosted '
    'server service service-accounts services session sessions settings setup share shared shop sign-in sign-out sign-up signed-out '
    'signin signout signup site sitemap skills slack software solutions sso start static status store stripe studio subscribe '
    'subscription support swarm system team teams terms test tests token tokens tools trace traces trust undefined null unsubscribe '
    'update updates upgrade upload uploads usage use-cases user users v1 v2 v3 verify version versions video videos web webhook '
    'webhooks welcome well-known why widget workflow workflows workspace workspaces www zh', ' '));
$$;

DO $$
DECLARE
  holders integer;
BEGIN
  SELECT count(*) INTO holders FROM lux_workspace_slugs WHERE slug = 'results';
  IF holders > 0 THEN
    RAISE NOTICE 'Workspaces using newly reserved addresses: %', holders;
  END IF;
END;
$$;

INSERT INTO lux_migrations(version) VALUES(95) ON CONFLICT DO NOTHING;
COMMIT;
