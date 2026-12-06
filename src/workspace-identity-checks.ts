import type { PostgresStore } from "./postgres.ts";
import { database } from "./postgres.ts";

// Clerk identity checks are reused for up to one minute, matching Clerk's
// session token lifetime. A new SSO or directory revision invalidates every
// entry, and a directory event for a person clears that person's entries.
export const IDENTITY_CHECK_MS = 60000;
type Store = Pick<PostgresStore, "owner" | "query">;
type Check = {
  actor: string;
  sessionId: string;
  kind: "sso" | "directory";
  revision: string;
};

// Returns the saved value, if any, and the generation a new check must save.
export async function rememberedIdentityCheck(store: Store, check: Check) {
  const row = (
    await store.query(
      `SELECT COALESCE(g.generation,0)::text AS generation,c.value
       FROM (SELECT 1) one
       LEFT JOIN lux_workspace_identity_generations g ON g.owner=$1 AND g.actor=$2
       LEFT JOIN lux_workspace_identity_checks c ON c.owner=$1 AND c.actor=$2
         AND c.session_id=$3 AND c.kind=$4 AND c.revision=$5
         AND c.generation=COALESCE(g.generation,0) AND c.checked_until>$6`,
      [
        store.owner,
        check.actor,
        check.sessionId,
        check.kind,
        check.revision,
        new Date(Date.now()),
      ],
    )
  ).rows[0];
  return {
    value: (row.value ?? undefined) as string | undefined,
    generation: row.generation as string,
  };
}

export async function rememberIdentityCheck(
  store: Store,
  check: Check & { generation: string },
  value: string,
  sessionExpiresAt: number,
) {
  await store.query(
    `INSERT INTO lux_workspace_identity_checks(owner,actor,session_id,kind,revision,generation,value,checked_until)
     VALUES($1,$2,$3,$4,$5,$6::bigint,$7,$8) ON CONFLICT(owner,actor,session_id,kind)
     DO UPDATE SET revision=EXCLUDED.revision,generation=EXCLUDED.generation,value=EXCLUDED.value,checked_until=EXCLUDED.checked_until`,
    [
      store.owner,
      check.actor,
      check.sessionId,
      check.kind,
      check.revision,
      check.generation,
      value,
      new Date(Math.min(Date.now() + IDENTITY_CHECK_MS, sessionExpiresAt)),
    ],
  );
}

// Commits on its own connection so a later rollback cannot undo it.
export async function forgetIdentityChecks(owner: string, actor: string) {
  await database().query(
    `INSERT INTO lux_workspace_identity_generations(owner,actor,generation) VALUES($1,$2,1)
     ON CONFLICT(owner,actor) DO UPDATE SET generation=lux_workspace_identity_generations.generation+1`,
    [owner, actor],
  );
}

// Expired checks are useless; remove them in bounded batches.
export async function pruneIdentityChecks() {
  await database().query(
    `DELETE FROM lux_workspace_identity_checks WHERE ctid IN (
      SELECT ctid FROM lux_workspace_identity_checks WHERE checked_until<now()-interval '1 hour' LIMIT 5000)`,
  );
}
