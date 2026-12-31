import { AsyncLocalStorage } from "node:async_hooks";
import type { Agent, Project, Run } from "./domain.ts";
import { newestCommit } from "./github-source.ts";
import type { PostgresStore } from "./postgres.ts";
import { projectRepository } from "./repository-address.ts";

// One attempt only. A queued start reads HEAD again on its next turn.
const defaults = new AsyncLocalStorage<{
  agentId: string;
  source: NonNullable<Run["investigation"]>;
}>();

// Read before the outermost transaction, including the one that saves a
// request receipt. No workspace or platform lock is held while Git answers.
export async function admissionTransaction<T>(
  store: PostgresStore,
  { agentId, signal }: { agentId?: string; signal?: AbortSignal },
  work: () => Promise<T>,
) {
  const admit = () => store.transaction(work);
  if (!agentId || signal?.aborted) return admit();
  const { rows } = await store.query(
    `SELECT p.data->>'origin' AS origin
       FROM lux_records a JOIN lux_records p ON p.owner=a.owner
        AND p.kind='project' AND p.id=(a.data->>'projectId')::uuid
      WHERE a.owner=$1 AND a.kind='agent' AND a.id=$2
        AND a.data->>'branch' IS NULL AND p.data->'privateRepository' IS NULL`,
    [store.owner, agentId],
  );
  const repository = rows[0] && projectRepository(rows[0]);
  if (!repository) return admit();
  // Without a name the worker still resolves the commit as usual. Only
  // another investigation of this repository can have to wait for it.
  const head = await newestCommit(
    repository,
    undefined,
    undefined,
    signal ?? AbortSignal.timeout(1000),
  ).catch(() => undefined);
  if (!head || head.branch === "HEAD") return admit();
  return defaults.run({ agentId, source: { repository, ...head } }, admit);
}

// Recheck the target under the workspace lock. The saved agent continues
// to follow GitHub's default. Only this run keeps the commit we compared.
export function defaultInvestigation(agent: Agent, project: Project) {
  const read = defaults.getStore();
  if (
    read &&
    read.agentId === agent.id &&
    !agent.branch &&
    !project.privateRepository &&
    projectRepository(project) === read.source.repository
  )
    return read.source;
}
