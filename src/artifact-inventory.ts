import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentsAPI } from "./provider.ts";
import { ensure } from "./domain.ts";

type Inventory = Awaited<ReturnType<AgentsAPI["listArtifacts"]>>;
const context = new AsyncLocalStorage<{
  api: AgentsAPI;
  sessionId: string;
  turnId: string;
  page?: Inventory;
}>();

// Only a retention pass can reuse an inventory fetched by the provider itself.
// Never accept artifact metadata from an RPC caller as download authorization.
export async function withArtifactInventory<T>(
  api: AgentsAPI,
  sessionId: string,
  turnId: string,
  retain: () => Promise<T>,
) {
  const page = await api.listArtifacts(sessionId);
  ensure(Array.isArray(page.data), "Artifact inventory is unavailable.", 502);
  const scope = { api, sessionId, turnId, page: page as Inventory | undefined };
  try {
    return await context.run(scope, retain);
  } finally {
    // Also release the inventory from any async work that outlives the pass.
    scope.page = undefined;
  }
}

export async function artifactInventory(
  api: AgentsAPI,
  sessionId: string,
  turnId: string,
): Promise<Inventory> {
  const scope = context.getStore();
  return scope?.api === api &&
    scope.sessionId === sessionId &&
    scope.turnId === turnId &&
    scope.page
    ? scope.page
    : api.listArtifacts(sessionId);
}
