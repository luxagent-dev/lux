import {
  putEvidence,
  readEvidence,
  listRunEvidence,
  deleteEvidenceBatch,
} from "./evidence-bucket.ts";
import { ensure } from "./domain.ts";
import { digest } from "./secrets.ts";

// The production release workflow is serialized. Reserve one fixed object, so
// even an interrupted check cannot accumulate orphaned probe objects. A stale
// object fails the next write (If-None-Match), then gets a bounded cleanup attempt.
const owner = "__release_storage__";
const runId = "00000000-0000-4000-8000-000000000001";
const id = "00000000-0000-4000-8000-000000000002";

export async function checkEvidenceStorage() {
  const deadline = Date.now() + 10000;
  // Compute the same reserved reference even if a PUT response is lost.
  const row = {
    runId,
    id,
    key: `evidence/${digest(owner)}/${runId}/${id}.json`,
  };
  const remove = async (until: number) => {
    const result = await deleteEvidenceBatch(owner, [row], until);
    ensure(
      result.confirmed.has(id),
      "Release evidence deletion was not confirmed.",
      503,
    );
  };
  try {
    const evidence = {
      id,
      runId,
      createdAt: "2000-01-01T00:00:00.000Z",
      kind: "http" as const,
      phase: "explore" as const,
      contextId: "release-storage",
      action: { method: "GET" },
      observation: { body: "Lux release storage check." },
    };
    const blob = await putEvidence(owner, evidence, deadline);
    await readEvidence(owner, runId, id, blob.key, blob.hash, deadline);
    const listed = await listRunEvidence(owner, runId, 1, null, deadline);
    ensure(
      listed.rows.length === 1 && listed.rows[0]!.id === id && !listed.cursor,
      "Release evidence was not listed.",
      503,
    );
    await remove(deadline);
    const after = await listRunEvidence(owner, runId, 1, null, deadline);
    ensure(
      after.rows.length === 0 && !after.cursor,
      "Release evidence still exists after deletion.",
      503,
    );
    return { passed: true as const };
  } catch (error) {
    try {
      await remove(Date.now() + 5000);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Release storage check and cleanup failed.",
      );
    }
    throw error;
  }
}
