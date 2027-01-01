import { fixesDestination } from "./github-fixes.ts";
import { githubReturnDestination } from "./github-deployments.ts";
import type { connectionReturn } from "./integration-workspace.ts";
import { UserError } from "./user-error.ts";

// The installation is complete. Only a record still in the authorized
// workspace can reopen settings. An expired attempt's restart page is unrelated.
export async function githubSuccess(
  store: {
    get(
      kind: "agent" | "finding" | "project",
      id: string,
    ): Promise<{ id: string }> | { id: string };
  },
  agentId: string | undefined,
  returnTo: string | undefined,
  attempt: ReturnType<typeof connectionReturn>,
) {
  const destination = githubReturnDestination(agentId, returnTo);
  const page = attempt?.fixes;
  if (!page || agentId || returnTo) return destination;
  destination.searchParams.delete("github");
  try {
    await store.get(page.kind, page.id);
  } catch (error) {
    if (error instanceof UserError && [403, 404].includes(error.status))
      return destination;
    throw error;
  }
  const { search, hash } = fixesDestination(page);
  destination.search = search;
  destination.hash = hash;
  return destination;
}
