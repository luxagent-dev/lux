import type { CustomerAccess } from "./customer-access.ts";
import { ensure, UserError } from "./domain.ts";
import { issueAccessInput, issueActionInput } from "./issue-inputs.ts";
import {
  destinations,
  issueRoute,
  previewIssue,
  routes,
} from "./issue-tracking.ts";
import { requireAccountNotDeleted } from "./account-status.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";
import type { PostgresStore } from "./postgres.ts";

// Administrators may select their own active credentials and workspace service
// tokens. An operator's personal tokens never appear in another person's picker.
export async function issueClients(store: PostgresStore) {
  const actor = currentWorkspaceRequest()?.actor ?? store.owner;
  const { rows } = await store.query(
    `WITH clients AS (
    SELECT id,name,scopes FROM lux_agent_connections WHERE owner=$2 AND revoked_at IS NULL AND code_used AND expires_at>now()
    UNION ALL SELECT t.id,t.name,t.scopes FROM lux_customer_tokens t WHERE (t.owner=$2 OR (t.owner=$1 AND t.service_account_id IS NOT NULL
      AND EXISTS(SELECT FROM lux_workspace_service_accounts s WHERE s.owner=$1 AND s.id=t.service_account_id AND s.revoked_at IS NULL AND s.role IN ('admin','operator'))))
      AND t.revoked_at IS NULL AND t.expires_at>now())
    SELECT id,name,'write'=ANY(scopes) AS writable,
      ARRAY(SELECT a.project_id FROM lux_issue_access a JOIN lux_issue_routes r USING(owner,project_id,revision)
        WHERE a.owner=$1 AND a.access_id=c.id) AS projects
    FROM clients c WHERE 'read'=ANY(scopes) ORDER BY name,id`,
    [store.owner, actor],
  );
  return rows as {
    id: string;
    name: string;
    writable: boolean;
    projects: string[];
  }[];
}

export async function saveIssueAccess(
  store: PostgresStore,
  project: string,
  body: unknown,
) {
  const input = issueAccessInput.parse(body);
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    const route = await issueRoute(store, project);
    ensure(
      route.revision === input.revision,
      "Issue settings changed. Review the destination again.",
      409,
    );
    if (input.allowed) {
      ensure(
        route.active && ["linear", "jira"].includes(route.tracker),
        "Choose a connected Linear team or Jira space first.",
        409,
      );
      const clients = await issueClients(store);
      ensure(
        clients.some((c) => c.id === input.accessId && c.writable),
        "Choose an active connection with read and write access.",
        403,
      );
      await store.query(
        `INSERT INTO lux_issue_access(owner,project_id,access_id,revision) VALUES($1,$2,$3,$4)
        ON CONFLICT(owner,project_id,access_id) DO UPDATE SET revision=$4,grant_id=gen_random_uuid() WHERE lux_issue_access.revision<>$4`,
        [store.owner, project, input.accessId, route.revision],
      );
    } else
      await store.query(
        "DELETE FROM lux_issue_access WHERE owner=$1 AND project_id=$2 AND access_id=$3",
        [store.owner, project, input.accessId],
      );
    store.noteAuditResource(
      "issue-access",
      input.accessId,
      input.allowed ? "allow" : "revoke",
    );
    return issueClients(store);
  });
}

// The projects where this agent may ask to file or link an issue.
async function issueGrants(
  store: PostgresStore,
  access: CustomerAccess,
  project?: string,
) {
  ensure(
    access.scopes.includes("read") && access.scopes.includes("write"),
    "Read and write access required.",
    403,
  );
  const { rows } = await store.query(
    `SELECT a.project_id AS project,a.grant_id AS grant FROM lux_issue_access a JOIN lux_issue_routes r USING(owner,project_id,revision)
    WHERE a.owner=$1 AND ($2::uuid IS NULL OR a.project_id=$2) AND a.access_id::text=$3
      AND (EXISTS(SELECT FROM lux_agent_connections c WHERE c.id=a.access_id AND c.owner=$4 AND c.revoked_at IS NULL AND c.expires_at>now() AND c.code_used AND c.scopes @> ARRAY['read','write'])
       OR EXISTS(SELECT FROM lux_customer_tokens t WHERE t.id=a.access_id AND t.owner=$4 AND t.revoked_at IS NULL AND t.expires_at>now() AND t.scopes @> ARRAY['read','write']))`,
    [
      store.owner,
      project ?? null,
      access.id,
      access.serviceAccountId ? store.owner : (access.actor ?? store.owner),
    ],
  );
  ensure(rows.length, "Issue access is read only for this project.", 403);
  return rows as { project: string; grant: string }[];
}
export async function issueGrant(
  store: PostgresStore,
  project: string,
  access: CustomerAccess,
) {
  return (await issueGrants(store, access, project))[0]!.grant;
}

// The Linear teams where the caller may link an issue of this project, or of
// any project. Undefined means every team: until a project saves a tracker, its
// findings can link to any, though agent tools can't link there at all.
export async function linkableTeams(
  store: PostgresStore,
  access?: CustomerAccess,
  project?: string,
) {
  let projects = await routes(store, project);
  if (access?.transport !== "mcp" && projects.some(({ revision }) => !revision))
    return;
  projects = projects.filter(
    ({ revision, tracker, active }) =>
      revision && tracker === "linear" && active,
  );
  if (access) {
    const granted = await issueGrants(store, access, project);
    projects = projects.filter(({ id }) =>
      granted.some((grant) => grant.project === id),
    );
  }
  if (!projects.length) return [];
  // Linking needs a team that is still private.
  return (await destinations(store, "linear"))
    .filter((team) =>
      projects.some(
        ({ destination, connection }) =>
          destination === team.destination && connection === team.connection,
      ),
    )
    .map(({ destination }) => destination);
}
export async function prepareIssueApproval(
  store: PostgresStore,
  project: string,
  access: CustomerAccess,
  body: unknown,
) {
  const input = issueActionInput.parse(body);
  const grant = await issueGrant(store, project, access);
  const p = await previewIssue(store, project, input.findingId);
  ensure(
    p.route.active && p.preview === input.preview,
    "Preview the current destination and issue again.",
    409,
  );
  ensure(
    !input.issueId || p.route.tracker === "linear",
    "Only Linear supports linking.",
    409,
  );
  ensure(
    !p.link,
    "The finding already has an issue. Read its link in the preview.",
    409,
  );
  return {
    scope: { grant },
    facts: [
      { label: "Project", value: p.route.name },
      {
        label: p.route.tracker === "linear" ? "Linear team" : "Jira space",
        value: p.route.label,
      },
      { label: "Finding", value: p.issue.title },
      ...(input.issueId
        ? [{ label: "Link Linear issue", value: input.issueId }]
        : [
            { label: "Create issue", value: p.issue.body },
            ...(p.issue.jira
              ? [
                  { label: "View finding in Lux", value: p.issue.sourceUrl },
                  { label: "Jira type", value: p.issue.jira.issueTypeId },
                  { label: "Jira label", value: p.issue.jira.label },
                ]
              : []),
          ]),
    ],
  };
}

// Keep a minimal outcome for personal and company clients. Never copy the
// request, provider reply or finding text into an audit record.
export async function auditIssueRequest(
  store: PostgresStore,
  access: CustomerAccess | undefined,
  request: Request,
  work: () => Promise<Response>,
) {
  const match = new URL(request.url).pathname.match(
    /^\/api(?:\/v1)?\/projects\/([a-f0-9-]{36})\/(issue(?:-tracking|-access|-preview)?)\/?$/,
  );
  if (!access || !match) return work();
  const record = async (outcome: string) => {
    await store.query(
      "INSERT INTO lux_issue_activity(owner,project_id,access_id,operation,outcome) VALUES($1,$2,$3,$4,$5)",
      [
        store.owner,
        match[1],
        access.id,
        request.method + " " + match[2],
        outcome,
      ],
    );
  };
  let response;
  try {
    response = await work();
  } catch (error) {
    await record(
      error instanceof UserError && [403, 404].includes(error.status)
        ? "denied"
        : "failed",
    );
    throw error;
  }
  await record(
    response.ok
      ? "succeeded"
      : response.status === 403
        ? "approval_requested"
        : "failed",
  );
  return response;
}
