import { identityDirectory, memberId } from "./identity.ts";
import {
  activeAdministrator,
  creator,
  fingerprint,
  usableAt,
} from "./administrator-conditions.ts";
import { cancelInvitationsFrom } from "./invitation-access.ts";
import { log } from "./operational-logs.ts";
import { PostgresStore } from "./postgres.ts";
import type { TokenCreator } from "./service-account-inputs.ts";

// A fingerprint of the person a service token leads back to, or nothing when it
// could lead to several.
export async function tokenOrigin(store: PostgresStore, id: string) {
  const { rows } = await store.query(
    `WITH RECURSIVE services AS MATERIALIZED (
       SELECT s.id,${fingerprint("'service:'||s.id")} AS creator
       FROM lux_workspace_service_accounts s WHERE s.owner=$1
     ), origins(created_at,creator) AS (
       SELECT t.created_at,${creator("t")} FROM lux_customer_tokens t WHERE t.owner=$1 AND t.id=$2
       UNION
       SELECT p.created_at,${creator("p")} FROM origins o
       JOIN services s ON s.creator=o.creator
       JOIN lux_customer_tokens p ON p.owner=$1 AND p.service_account_id=s.id AND ${usableAt("o.created_at")})
     SELECT DISTINCT creator FROM origins WHERE creator NOT IN (SELECT creator FROM services) LIMIT 2`,
    [store.owner, id],
  );
  return rows.length === 1 ? (rows[0].creator as string) : undefined;
}

// The people each unexpired service token can be traced back to, and whether it
// has stopped. This follows the same rule as TOKEN_CREATOR_ACTIVE. A token made
// with another token leads to whoever created that one.
export async function tokenCreators(store: PostgresStore) {
  const { rows } = await store.query(
    `WITH RECURSIVE services AS MATERIALIZED (
       SELECT s.id,${fingerprint("'service:'||s.id")} AS creator
       FROM lux_workspace_service_accounts s WHERE s.owner=$1
     ), people AS MATERIALIZED (
       SELECT m.id,m.email,(${activeAdministrator}) AS administrator,${fingerprint("m.actor")} AS creator
       FROM lux_workspace_members m WHERE m.owner=$1
     ), origins(token,admin,created_at,creator) AS (
       SELECT t.id,'admin'=ANY(t.scopes),t.created_at,${creator("t")} FROM lux_customer_tokens t
       WHERE t.owner=$1 AND t.service_account_id IS NOT NULL AND t.revoked_at IS NULL AND t.expires_at>now()
       UNION
       SELECT o.token,o.admin,p.created_at,${creator("p")} FROM origins o
       JOIN services s ON s.creator=o.creator
       JOIN lux_customer_tokens p ON p.owner=$1 AND p.service_account_id=s.id AND ${usableAt("o.created_at")})
     SELECT DISTINCT o.token,p.id AS "memberId",p.email,COALESCE(p.administrator,false) AS administrator,o.admin
     FROM origins o LEFT JOIN people p ON p.creator=o.creator
     WHERE o.creator NOT IN (SELECT creator FROM services) ORDER BY p.email,p.id`,
    [store.owner],
  );
  const tokens = new Map<
    string,
    { creators: TokenCreator[]; stopped: boolean }
  >();
  for (const { token, admin, ...person } of rows) {
    const entry = tokens.get(token) ?? { creators: [], stopped: false };
    if (person.memberId) entry.creators.push(person);
    entry.stopped ||= admin && !person.administrator;
    tokens.set(token, entry);
  }
  return (id: string) => tokens.get(id) ?? { creators: [], stopped: false };
}

// Stops the admin tokens an actor created, the ones created with those, and
// the open invitations sent through them.
async function stopAdministratorTokens(
  store: PostgresStore,
  actor: string,
  owner?: string,
) {
  const created = `WITH RECURSIVE created(id,owner,service_account_id,created_at,revoked_at,expires_at) AS (
    SELECT t.id,t.owner,t.service_account_id,t.created_at,t.revoked_at,t.expires_at FROM lux_customer_tokens t
    WHERE ($2::text IS NULL OR t.owner=$2) AND t.service_account_id IS NOT NULL
      AND 'admin'=ANY(t.scopes) AND ${creator("t")}=${fingerprint("$1::text")}
    UNION
    SELECT t.id,t.owner,t.service_account_id,t.created_at,t.revoked_at,t.expires_at FROM created c
    JOIN lux_customer_tokens t ON t.owner=c.owner AND t.service_account_id IS NOT NULL
      AND 'admin'=ANY(t.scopes) AND ${creator("t")}=${fingerprint("'service:'||c.service_account_id")}
      AND t.created_at BETWEEN c.created_at AND LEAST(COALESCE(c.revoked_at,'infinity'),c.expires_at))`;
  const invitations = await store.query(
    `${created} UPDATE lux_workspace_invitations i SET revoked_at=now()
     WHERE i.accepted_at IS NULL AND i.revoked_at IS NULL AND EXISTS(
       SELECT 1 FROM created c WHERE c.owner=i.owner AND i.created_by='service:'||c.service_account_id
         AND i.created_at BETWEEN c.created_at AND LEAST(COALESCE(c.revoked_at,'infinity'),c.expires_at))
     RETURNING i.id`,
    [actor, owner ?? null],
  );
  for (const { id } of invitations.rows)
    store.noteAuditResource("workspace-invitation", id, "cancel");
  const tokens = await store.query(
    `${created} UPDATE lux_customer_tokens SET revoked_at=now()
     WHERE id IN (SELECT id FROM created) AND revoked_at IS NULL RETURNING id`,
    [actor, owner ?? null],
  );
  for (const { id } of tokens.rows)
    store.noteAuditResource("service-token", id, "revoke");
}

// The verified addresses the sign-in system has for a person. When the lookup fails, the
// saved addresses are used. Call this before taking a workspace lock, since it
// can be a network request.
export async function personAddresses(actor: string) {
  try {
    return await (await identityDirectory()).addresses(actor);
  } catch (error) {
    log.warn("A person's addresses could not be read.", error);
    return [];
  }
}

// The address a person has verified, while their account can be read. Call this
// before taking a workspace lock too.
export async function verifiedAddress(actor: string) {
  try {
    return (await (await identityDirectory()).requireActiveAccount(actor))
      .verifiedEmail;
  } catch {
    return undefined;
  }
}

// Cancels the open invitations sent to a person who was removed. Someone removed
// from a self-hosted server can be invited again, so later invitations stay.
export async function cancelInvitationsTo(
  store: PostgresStore,
  actor: string,
  addresses: string[],
  owner?: string,
) {
  const known = `WITH known AS (
    SELECT lower(address) AS email FROM (
      SELECT unnest($3::text[]) AS address
      UNION SELECT email FROM lux_workspace_members WHERE actor=$1 AND NOT directory_managed
      UNION SELECT email FROM lux_workspace_invitations WHERE accepted_by=$1
      UNION SELECT email FROM lux_finding_team_members WHERE user_id=$4
      UNION SELECT email FROM lux_finding_team_invites WHERE accepted_user_id=$4
      UNION SELECT email FROM lux_local_people WHERE 'local:'||id=$1) saved
    WHERE address<>'')`;
  // The first deletion time stays the same when the event is repeated.
  const beforeDeletion =
    "created_at < COALESCE((SELECT deleted_at FROM lux_openai_keys WHERE owner=$1),'infinity')";
  const beforeRemoval =
    "created_at<=COALESCE((SELECT removed_at FROM lux_local_people WHERE 'local:'||id=$1),'infinity')";
  const values = [actor, owner ?? null, addresses, memberId(actor)];
  const cancelled = await store.query(
    `${known} UPDATE lux_workspace_invitations SET revoked_at=now()
     WHERE lower(email) IN (SELECT email FROM known) AND ($2::text IS NULL OR owner=$2)
       AND accepted_at IS NULL AND revoked_at IS NULL AND ${beforeRemoval} AND ${beforeDeletion} RETURNING id`,
    values,
  );
  for (const { id } of cancelled.rows)
    store.noteAuditResource("workspace-invitation", id, "cancel");
  await store.query(
    `${known} UPDATE lux_finding_team_invites SET cancelled_at=now()
     WHERE lower(email) IN (SELECT email FROM known) AND ($2::text IS NULL OR owner=$2)
       AND accepted_at IS NULL AND cancelled_at IS NULL AND ${beforeRemoval} AND ${beforeDeletion}`,
    values,
  );
}

// Call this when someone is removed or stops being an administrator. Without
// an owner, this covers every company and queue.
export async function endAdministratorAccess(
  store: PostgresStore,
  actor: string,
  owner?: string,
) {
  await stopAdministratorTokens(store, actor, owner);
  await store.query(
    "DELETE FROM lux_automation_grants WHERE actor=$1 AND ($2::text IS NULL OR owner=$2)",
    [actor, owner ?? null],
  );
  await cancelInvitationsFrom(store, actor, owner);
}

// Ends it in every company a person belongs to, or once belonged to, under
// that company's lock, and then in findings queues. If one company fails, the
// others are still done, and the error follows at the end.
export async function endAdministratorAccessEverywhere(actor: string) {
  const personal = new PostgresStore(actor);
  const { rows } = await personal.query(
    "SELECT owner FROM lux_workspace_members WHERE actor=$1 ORDER BY owner",
    [actor],
  );
  const errors: unknown[] = [];
  const attempt = (step: () => Promise<void>) =>
    step().catch((error: unknown) => errors.push(error));
  for (const { owner } of rows) {
    const store = new PostgresStore(owner, personal.pool);
    await attempt(() =>
      store.transaction(() => endAdministratorAccess(store, actor, owner)),
    );
  }
  await attempt(() => endAdministratorAccess(personal, actor));
  if (errors.length) throw errors[0];
}
