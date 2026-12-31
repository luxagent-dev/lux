import { operatorRole, requireOperator } from "./operator-access.ts";
import { ensure } from "./domain.ts";
import type { CustomerAccess } from "./customer-access.ts";
import type { PostgresStore } from "./postgres.ts";

type Database = Pick<PostgresStore, "owner" | "query">;
const permitted = (owner: string, access?: CustomerAccess) =>
  !access ||
  (access.owner === owner &&
    access.scopes.includes("observe") &&
    access.scopes.includes("cleanup"));

export async function canAcknowledgeDeletedAccountCleanup(
  store: Database,
  access?: CustomerAccess,
) {
  if (!permitted(store.owner, access)) return false;
  const role = await operatorRole(store);
  return role === "owner" || role === "admin";
}

export async function requireCleanupAcknowledgementAccess(
  store: Database,
  access?: CustomerAccess,
) {
  await requireOperator(store, "edit");
  ensure(
    permitted(store.owner, access),
    "Operator recovery requires observe and cleanup permission.",
    403,
  );
}
