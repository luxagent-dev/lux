import { ensure, type Finding } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";

export type IssuePayload = {
  revision: string;
  title: string;
  body: string;
  sourceUrl: string;
  validate: () => Promise<void>;
  // A person acts in the dashboard, not an agent or automatic filing.
  dashboard?: boolean;
  // The finding had an unconfirmed request when this began. It may only look
  // for that issue, even if someone clears the request in the meantime.
  pending?: boolean;
};

// Both providers reserve under the same workspace transaction lock. An intent
// with no link may already have succeeded remotely and blocks the other writer.
// If both have one, a person can still find or link either issue: a tracker with
// an intent never sends again.
// Until a project saves a tracker, each existing shortcut works on its own.
export async function guardIssue(
  store: PostgresStore,
  finding: Finding,
  tracker: "linear" | "jira",
  payload?: IssuePayload,
) {
  const other = tracker === "linear" ? "jira" : "linear";
  const { rows } = await store.query(
    `SELECT (SELECT revision FROM lux_issue_routes WHERE owner=$1 AND project_id=$3) AS revision,
      EXISTS(SELECT FROM lux_${other}_links WHERE owner=$1 AND finding_id=$2
        UNION ALL SELECT FROM lux_${other}_creations WHERE owner=$1 AND finding_id=$2
          AND NOT ($4 AND EXISTS(SELECT FROM lux_${tracker}_creations WHERE owner=$1 AND finding_id=$2))) AS taken`,
    [store.owner, finding.id, finding.projectId, !!payload?.dashboard],
  );
  ensure(
    !payload || !rows[0].taken,
    "This finding already has an issue or a pending request in another tracker.",
    409,
  );
  ensure(
    (rows[0].revision ?? undefined) === payload?.revision,
    "Review this project's issue settings before continuing.",
    409,
  );
  await payload?.validate();
}
