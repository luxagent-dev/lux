import { ensure } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";

// A finding's short code, such as NOR-12: its workspace's key and a number
// that counts up there. People may type it in lowercase.
export const findingCodePattern = /^[a-z]{2,5}-[1-9]\d{0,8}$/i;

// Finds the ID behind a code. Codes repeat across workspaces, so this reads one
// workspace: the open one, or a shared queue named by workspaceOwner. A code
// that does not exist and a queue the person cannot read get the same answer.
export async function findingIdForCode(
  store: PostgresStore,
  code: string,
  userId: string,
  workspaceOwner?: string | null,
): Promise<string> {
  const owner = workspaceOwner || store.owner;
  const row = (
    await store.query(
      `SELECT id::text FROM lux_records WHERE owner=$1 AND kind='finding' AND data->>'code'=$2
       AND (owner=$3 OR ($4::boolean AND EXISTS (
         SELECT 1 FROM lux_finding_team_members WHERE owner=$1 AND user_id=$5)))`,
      [
        owner,
        code.toUpperCase(),
        store.owner,
        !currentWorkspaceRequest()?.company,
        userId,
      ],
    )
  ).rows[0] as { id: string } | undefined;
  ensure(row, "Finding not found.", 404);
  return row.id;
}
