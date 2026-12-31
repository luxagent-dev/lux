import type { Finding, Run } from "./domain.ts";
import {
  openPrivateRepository,
  RepositoryAccessLost,
} from "./private-repositories.ts";
import type { PostgresStore } from "./postgres.ts";

const OPEN = "Open this finding in Lux to read it.";

/** Whether a finding is about a private repository: its lines are kept apart. */
export const isPrivateFinding = (finding: Pick<Finding, "sourceCode">) =>
  !!finding.sourceCode?.some((excerpt) => excerpt.text === undefined);

/** A finding as a chat, email or webhook may show it. About a private
 * repository, they get its title, its file and a link to Lux. */
export function sharedFinding<T extends Finding>(finding: T): T {
  if (!isPrivateFinding(finding)) return finding;
  return {
    ...finding,
    expected: OPEN,
    actual: OPEN,
    steps: OPEN,
    basis: OPEN,
    impact: undefined,
    suggestedFix: undefined,
    rootCause: undefined,
    note: undefined,
  };
}

/** A run's findings for a message in another service. GitHub is asked first
 * whether Lux may still read a private repository. */
export async function findingsToShare(store: PostgresStore, run: Run) {
  const findings = await store.forRun("finding", run.id);
  if (!run.investigation?.private || !findings.length) return findings;
  try {
    await openPrivateRepository(store, run.snapshot.project.id);
  } catch (error) {
    if (error instanceof RepositoryAccessLost) return [];
    throw error;
  }
  return findings.map(sharedFinding);
}
