import type { PostgresStore } from "./postgres.ts";

export type ReviewContext = {
  project: string | null;
  severity: import("./domain.ts").Finding["severity"] | null;
};

type Publication = ReviewContext & {
  owner: string;
  number: number;
  github_id: string;
  finding_id: string;
  run_id: string;
  commit_sha: string;
  attempted: boolean;
};

// A GitHub login, branch name or copied evidence block says nothing about
// who created a PR. Match the immutable GitHub ID and the workspace's original
// publication, then use the newest published revision for the same finding.
export async function reviewPublications(
  store: Pick<PostgresStore, "query" | "owner">,
  repository: string,
  numbers: number[],
) {
  if (!numbers.length) return new Map<number, Publication>();
  const result = await store.query(
    `SELECT DISTINCT ON (p.number) p.owner,p.number,p.github_id::text,s.finding_id,s.run_id,
            project.data->>'name' AS project, finding.data->>'severity' AS severity,
            s.commit_sha,r.data ? 'mergeVerification' AS attempted
     FROM lux_outcome_pulls p
     JOIN lux_outcome_publications s ON s.owner=p.owner AND s.pull_id=p.id
     JOIN lux_records r ON r.owner=s.owner AND r.kind='run' AND r.id=s.run_id
     LEFT JOIN lux_records finding ON finding.owner=s.owner AND finding.kind='finding' AND finding.id=s.finding_id
     LEFT JOIN lux_records project ON project.owner=finding.owner AND project.kind='project' AND project.id=(finding.data->>'projectId')::uuid
     WHERE p.owner=$1 AND coalesce(p.current_repository,p.repository)=$2
       AND p.number=ANY($3::int[]) AND p.github_id IS NOT NULL AND p.fix='lux'
       AND EXISTS (
         SELECT 1 FROM lux_outcome_publications first
         JOIN lux_records original ON original.owner=first.owner AND original.kind='run' AND original.id=first.run_id
         WHERE first.owner=p.owner AND first.pull_id=p.id AND first.finding_id=s.finding_id
           AND original.data->'repair' IS NOT NULL AND original.data#>>'{repair,pullNumber}' IS NULL
       )
     ORDER BY p.number,s.revision DESC,s.published_at DESC`,
    [store.owner, repository.toLowerCase(), numbers],
  );
  return new Map<number, Publication>(
    result.rows.map((row) => [row.number, row]),
  );
}

export type PublishedPull = {
  number: number;
  id?: number;
  head: { sha: string };
  merge_commit_sha?: string | null;
  merged_at?: string | null;
  repositoryId?: number;
};
export function matchesPublication(
  record: Publication | undefined,
  pr: PublishedPull,
) {
  return (
    !!record &&
    record.number === pr.number &&
    record.github_id === String(pr.id)
  );
}
