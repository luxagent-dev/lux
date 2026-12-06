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

export async function rememberedIdentityCheck(store: Store, check: Check) {
  const row = (
    await store.query(
      "SELECT value FROM lux_workspace_identity_checks WHERE owner=$1 AND actor=$2 AND session_id=$3 AND kind=$4 AND revision=$5 AND checked_until>$6",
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
  return row?.value as string | undefined;
}

export async function rememberIdentityCheck(
  store: Store,
  check: Check,
  value: string,
  sessionExpiresAt: number,
) {
  await store.query(
    `INSERT INTO lux_workspace_identity_checks(owner,actor,session_id,kind,revision,value,checked_until)
     VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(owner,actor,session_id,kind)
     DO UPDATE SET revision=EXCLUDED.revision,value=EXCLUDED.value,checked_until=EXCLUDED.checked_until`,
    [
      store.owner,
      check.actor,
      check.sessionId,
      check.kind,
      check.revision,
      value,
      new Date(Math.min(Date.now() + IDENTITY_CHECK_MS, sessionExpiresAt)),
    ],
  );
}

export async function forgetIdentityChecks(store: Store, actor: string) {
  await store.query(
    "DELETE FROM lux_workspace_identity_checks WHERE owner=$1 AND actor=$2",
    [store.owner, actor],
  );
}

// Expired checks are useless; remove them in bounded batches.
export async function pruneIdentityChecks() {
  await database().query(
    `DELETE FROM lux_workspace_identity_checks WHERE ctid IN (
      SELECT ctid FROM lux_workspace_identity_checks WHERE checked_until<now()-interval '1 hour' LIMIT 5000)`,
  );
}
