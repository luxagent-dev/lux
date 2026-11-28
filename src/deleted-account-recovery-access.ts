import { isOperator } from "./account-allowances.ts";
import { ensure } from "./domain.ts";
import type { CustomerAccess } from "./customer-access.ts";

export function canAcknowledgeDeletedAccountCleanup(
  owner: string,
  access?: CustomerAccess,
) {
  return (
    isOperator(owner) &&
    (!access ||
      (access.owner === owner &&
        access.scopes.includes("observe") &&
        access.scopes.includes("cleanup")))
  );
}

export function requireCleanupAcknowledgementAccess(
  owner: string,
  access?: CustomerAccess,
) {
  ensure(isOperator(owner), "Operator access is required.", 403);
  ensure(
    canAcknowledgeDeletedAccountCleanup(owner, access),
    "Operator recovery requires observe and cleanup permission.",
    403,
  );
}
