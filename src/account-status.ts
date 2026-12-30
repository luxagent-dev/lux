import { requireWorkspaceGrant } from "./workspace-request.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { ensure } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";

export async function isAccountDeleted(
  store: PostgresStore,
  actor = store.owner,
): Promise<boolean> {
  const deleted = await store.query(
    "SELECT 1 FROM lux_openai_keys WHERE owner=$1 AND deleted_at IS NOT NULL",
    [actor],
  );
  return !!deleted.rowCount;
}

// Whether somebody was removed from this self-hosted server.
export async function isPersonRemoved(
  store: PostgresStore,
  actor = store.owner,
): Promise<boolean> {
  if (!actor.startsWith("local:")) return false;
  const removed = await store.query(
    "SELECT 1 FROM lux_local_people WHERE 'local:'||id=$1 AND removed_at IS NOT NULL",
    [actor],
  );
  return !!removed.rowCount;
}

// Call inside the account transaction when persisting customer access. Cleanup
// deliberately bypasses this guard so deletion can finish after access revocation.
export async function requireAccountNotDeleted(store: PostgresStore) {
  if (store.accessChecked) return;
  if (isCustomerOperation()) await requireWorkspaceGrant(store);
  ensure(!(await isAccountDeleted(store)), "Account is deleted.", 403);
}

const customerOperation = new AsyncLocalStorage<boolean>();
export const isCustomerOperation = () => customerOperation.getStore() === true;
export function withCustomerOperation<T>(work: () => Promise<T>) {
  return customerOperation.run(true, work);
}

export function withInternalCleanup<T>(work: () => Promise<T>) {
  return customerOperation.run(false, work);
}
