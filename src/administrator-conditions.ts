// SQL conditions shared by everything that depends on an administrator.

// A person removed from a self-hosted server. Their memberships end in later
// steps, so check the account itself too.
export const removedPerson = (id: string) =>
  `EXISTS(SELECT 1 FROM lux_local_people p WHERE p.id::text=${id} AND p.removed_at IS NOT NULL)`;

// The same for the owner of that person's own workspace.
export const removedOwner = (owner: string) =>
  `EXISTS(SELECT 1 FROM lux_local_people p WHERE 'local:'||p.id=${owner} AND p.removed_at IS NOT NULL)`;

// SQL condition on member m.
export const activeAdministrator = `m.role='admin' AND m.revoked_at IS NULL
  AND NOT ${removedPerson("split_part(m.actor,':',2)")}`;

// What an administrator set up follows their role. A service token with the
// admin permission works while the administrator who created it is one, and so
// do the tokens created with it.

// Each service token starts its issuance key with a fingerprint of its creator.
// A token created with another one ends it with a fingerprint of the person who
// began the chain, once Lux knows who that is, and then only they count.
export const creator = (token: string) =>
  `COALESCE(NULLIF(split_part(${token}.issuance_key,':',3),''),split_part(${token}.issuance_key,':',1),'')`;
export const fingerprint = (actor: string) =>
  `encode(sha256(convert_to(${actor},'UTF8')),'hex')`;

// Whether token p could have created something at this time. A service account
// can have several tokens, so each one usable at that time counts.
export const usableAt = (time: string) =>
  `'admin'=ANY(p.scopes) AND p.created_at<=${time} AND ${time}<=LEAST(COALESCE(p.revoked_at,'infinity'),p.expires_at)`;

// SQL condition on token t: it has no admin permission, or everyone it can be
// traced back to is an administrator now.
export const TOKEN_CREATOR_ACTIVE = `(NOT 'admin'=ANY(t.scopes) OR t.service_account_id IS NULL OR NOT EXISTS(
  WITH RECURSIVE services AS MATERIALIZED (
    SELECT s.id,${fingerprint("'service:'||s.id")} AS creator
    FROM lux_workspace_service_accounts s WHERE s.owner=t.owner
  ), administrators AS MATERIALIZED (
    SELECT ${fingerprint("m.actor")} AS creator
    FROM lux_workspace_members m WHERE m.owner=t.owner AND ${activeAdministrator}
  ), origins(created_at,creator) AS (
    SELECT t.created_at,${creator("t")}
    UNION
    SELECT p.created_at,${creator("p")} FROM origins o
    JOIN services s ON s.creator=o.creator
    JOIN lux_customer_tokens p ON p.owner=t.owner AND p.service_account_id=s.id AND ${usableAt("o.created_at")})
  SELECT 1 FROM origins o
  WHERE o.creator NOT IN (SELECT creator FROM services)
    AND o.creator NOT IN (SELECT creator FROM administrators)))`;

// Each workspace's directory policy, with the company sign-in it depends on.
export const DIRECTORY_POLICY_SQL = `SELECT d.*,s.organization_id,s.connection_id,s.required_since
  FROM lux_workspace_directory d JOIN lux_workspace_sso s USING(owner)`;
