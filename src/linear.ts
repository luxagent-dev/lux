import { guardIssue, type IssuePayload } from "./issue-guard.ts";
import { ConnectionRestart, connectionState } from "./integration-workspace.ts";
import { messageLinks } from "./message-links.ts";
import { openPrivateRepository } from "./private-repositories.ts";
import {
  linearCreateSchema,
  linearLinkSchema,
  linearProjectSchema,
} from "./linear-inputs.ts";
import {
  isCustomerOperation,
  requireAccountNotDeleted,
  withCustomerOperation,
  withInternalCleanup,
} from "./account-status.ts";
import { createHash, randomBytes } from "node:crypto";
import * as z from "zod";
import { fullUrl } from "./http-url.ts";
import { appOrigin } from "./agent-oauth.ts";
import { ensure, UserError, type Finding } from "./domain.ts";
import { PostgresStore } from "./postgres.ts";
import { seal, unseal } from "./secrets.ts";
import { allSettled } from "./settled.ts";
import { findingReportFields } from "./finding-report.ts";

const oauthToken = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
  // Space-separated, or an array for apps created before December 2023.
  scope: z.union([z.string(), z.array(z.string())]).optional(),
});
// Status sync moves issues and comments on them, which needs write.
export const LINEAR_SCOPE = "read,write";
const grantedScopes = (scope: string | string[] | undefined) =>
  (Array.isArray(scope) ? scope : (scope || "").split(/[\s,]+/)).filter(
    Boolean,
  );
export const linearState = z.object({ name: z.string(), type: z.string() });
const issue = z.object({
  state: linearState.nullish(),
  id: z.string().uuid(),
  identifier: z.string(),
  title: z.string(),
  url: fullUrl.refine((value) => {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "linear.app";
  }),
});
const team = z.object({
  id: z.string().uuid(),
  name: z.string(),
  key: z.string(),
  private: z.boolean().optional(),
});

function clientId() {
  const value = process.env.LINEAR_CLIENT_ID;
  ensure(value, "Set LINEAR_CLIENT_ID to connect Linear.", 503);
  return value;
}
export function linearCallback() {
  return `${appOrigin()}/api/integrations/linear/callback`;
}
export function linearAuthorization(
  owner: string,
  findingId: string | undefined,
  actor: string,
) {
  if (findingId) findingId = z.string().uuid().parse(findingId);
  const state = connectionState("linear", owner, actor, { findingId });
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const url = new URL("https://linear.app/oauth/authorize");
  url.search = new URLSearchParams({
    client_id: clientId(),
    redirect_uri: linearCallback(),
    response_type: "code",
    scope: LINEAR_SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "consent",
  }).toString();
  const cookie = seal(
    JSON.stringify({
      owner,
      actor,
      state,
      verifier,
      findingId,
      expires: Date.now() + 600000,
    }),
    "linear-oauth-state",
  );
  return { url: url.toString(), cookie };
}
export function linearOAuthState(
  cookie: string | undefined,
  owner: string,
  state: string,
  actor: string,
) {
  if (!cookie) throw new ConnectionRestart();
  let decoded: unknown;
  try {
    decoded = JSON.parse(unseal(cookie, "linear-oauth-state"));
  } catch {
    throw new UserError("Linear connection expired. Try again.", 400);
  }
  const parsed = z
    .object({
      owner: z.string(),
      actor: z.string().optional(),
      state: z.string(),
      verifier: z.string(),
      findingId: z.string().uuid().optional(),
      expires: z.number(),
    })
    .safeParse(decoded);
  ensure(parsed.success, "Linear connection expired. Try again.");
  const value = parsed.data;
  if (
    value.state !== state ||
    value.expires <= Date.now() ||
    value.actor !== actor
  )
    throw new ConnectionRestart();
  ensure(value.owner === owner, "Linear connection expired. Try again.");
  return { verifier: value.verifier, findingId: value.findingId };
}
async function tokenRequest(body: URLSearchParams) {
  const response = await fetch("https://api.linear.app/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(12000),
  });
  if (
    body.get("grant_type") === "refresh_token" &&
    [400, 401, 403].includes(response.status)
  )
    throw new UserError("Reconnect Linear in Settings.", 409);
  ensure(response.ok, "Linear could not complete the connection.", 502);
  return oauthToken.parse(await response.json());
}
export async function graphQL<T>(
  token: string,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  const response = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(12000),
  });
  ensure(response.ok, "Linear is unavailable. Try again.", 502);
  const result = (await response.json()) as { data?: T; errors?: unknown[] };
  ensure(
    !result.errors?.length && result.data,
    "Linear rejected the request.",
    502,
  );
  return result.data;
}
export async function connectLinear(
  store: PostgresStore,
  code: string,
  verifier: string,
) {
  await requireAccountNotDeleted(store);
  const token = await tokenRequest(
    new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId(),
      redirect_uri: linearCallback(),
      code_verifier: verifier,
    }),
  );
  const data = await graphQL<{ organization: { id: string; name: string } }>(
    token.access_token,
    "query { organization { id name } }",
  );
  const workspace = z
    .object({ id: z.string(), name: z.string() })
    .parse(data.organization);
  await store.transaction(async () => {
    await requireAccountNotDeleted(store);
    await store.query(
      `INSERT INTO lux_linear_connections(owner,workspace_id,workspace_name,access_box,refresh_box,expires_at,scope)
     VALUES($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT(owner) DO UPDATE SET workspace_id=$2,workspace_name=$3,access_box=$4,
       routing_id=gen_random_uuid(),refresh_box=$5,expires_at=$6,scope=$7,updated_at=now()`,
      [
        store.owner,
        workspace.id,
        workspace.name,
        seal(token.access_token, `${store.owner}:linear:access`),
        seal(token.refresh_token, `${store.owner}:linear:refresh`),
        new Date(Date.now() + token.expires_in * 1000),
        grantedScopes(token.scope).join(" "),
      ],
    );
  });
  return workspace;
}
export async function accessToken(store: PostgresStore) {
  const read = async () => {
    const row = (
      await store.query(
        "SELECT access_box,refresh_box,expires_at FROM lux_linear_connections WHERE owner=$1",
        [store.owner],
      )
    ).rows[0];
    return {
      row,
      token:
        row && new Date(row.expires_at).getTime() > Date.now() + 60000
          ? unseal(row.access_box, `${store.owner}:linear:access`)
          : undefined,
    };
  };
  // Most reads find a current token. Only a refresh takes a lock, and it is the
  // token's own, so the account doesn't wait for Linear.
  const [, current] = await Promise.all([
    requireAccountNotDeleted(store),
    read(),
  ]);
  ensure(current.row, "Connect Linear in Settings first.", 409);
  if (current.token) return current.token;
  // Access can end while this waits for its turn or for the answer, so check it
  // again each time. Only the save itself isn't a change a person made.
  const allowed = isCustomerOperation()
    ? () => withCustomerOperation(() => requireAccountNotDeleted(store))
    : () => requireAccountNotDeleted(store);
  const refresh = async () => {
    await allowed();
    // Another request may have refreshed the token while this one waited.
    const { row, token: refreshed } = await read();
    ensure(row, "Connect Linear in Settings first.", 409);
    if (refreshed) return refreshed;
    let token;
    try {
      token = await tokenRequest(
        new URLSearchParams({
          grant_type: "refresh_token",
          client_id: clientId(),
          refresh_token: unseal(
            row.refresh_box,
            `${store.owner}:linear:refresh`,
          ),
        }),
      );
    } catch (cause) {
      const latest = await read();
      if (latest.token && latest.row.refresh_box !== row.refresh_box)
        return latest.token;
      if (cause instanceof UserError) throw cause;
      throw new UserError("Linear is unavailable. Try again.", 502, { cause });
    }
    // Someone may have connected Linear again meanwhile. Keep their token.
    const saved = await store.query(
      "UPDATE lux_linear_connections SET access_box=$2,refresh_box=$3,expires_at=$4,updated_at=now() WHERE owner=$1 AND refresh_box=$5 AND NOT EXISTS(SELECT FROM lux_openai_keys WHERE owner=$1 AND deleted_at IS NOT NULL)",
      [
        store.owner,
        seal(token.access_token, `${store.owner}:linear:access`),
        seal(token.refresh_token, `${store.owner}:linear:refresh`),
        new Date(Date.now() + token.expires_in * 1000),
        row.refresh_box,
      ],
    );
    if (saved.rowCount) return token.access_token;
    const latest = await read();
    await allowed();
    ensure(latest.token, "Connect Linear in Settings first.", 409);
    return latest.token;
  };
  const token = await withInternalCleanup(() =>
    store.withOwnLock(`linear-token:${store.owner}`, refresh),
  );
  // The old token no longer works, so the new one is saved even for someone who
  // lost access meanwhile. They don't get it.
  await allowed();
  return token;
}
export async function linearStatus(store: PostgresStore) {
  const row = (
    await store.query(
      "SELECT workspace_name,scope FROM lux_linear_connections WHERE owner=$1",
      [store.owner],
    )
  ).rows[0];
  return {
    connected: Boolean(row),
    workspace: row?.workspace_name as string | undefined,
    // Connections made before status sync must reconnect to grant write.
    syncsStatus: grantedScopes(row?.scope ?? undefined).includes("write"),
  };
}
export async function disconnectLinear(store: PostgresStore) {
  const connection = async () => {
    await requireAccountNotDeleted(store);
    const row = (
      await store.query(
        "SELECT access_box,refresh_box FROM lux_linear_connections WHERE owner=$1",
        [store.owner],
      )
    ).rows[0];
    ensure(row, "Linear is not connected.", 404);
    return row;
  };
  // Linear can be slow, so ask before holding the account.
  const asked = await connection();
  const results = await Promise.all(
    (["access", "refresh"] as const).map((kind) =>
      fetch("https://api.linear.app/oauth/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token: unseal(asked[`${kind}_box`], `${store.owner}:linear:${kind}`),
          token_type_hint: `${kind}_token`,
        }),
        signal: AbortSignal.timeout(6000),
      }),
    ),
  );
  ensure(
    results.every((result) => result.ok || result.status === 400),
    "Linear could not revoke access. Try again.",
    502,
  );
  return store.transaction(async () => {
    const current = await connection();
    ensure(
      current.access_box === asked.access_box &&
        current.refresh_box === asked.refresh_box,
      "The Linear connection changed. Try again.",
      409,
    );
    await store.query("DELETE FROM lux_linear_connections WHERE owner=$1", [
      store.owner,
    ]);
    return { connected: false };
  });
}
export async function linearTeams(
  store: PostgresStore,
  allowedTeamId?: string,
) {
  const data = await graphQL<{ teams: { nodes: unknown[] } }>(
    await accessToken(store),
    "query { teams(first: 100) { nodes { id name key private } } }",
  );
  const teams = z.array(team).parse(data.teams.nodes);
  return allowedTeamId
    ? teams.filter((team) => team.id === allowedTeamId)
    : teams;
}
export async function linearIssues(
  store: PostgresStore,
  query: string,
  // Every team when left out.
  teams?: string[],
) {
  const text = z.string().trim().min(3).max(100).parse(query);
  const token = await accessToken(store);
  if (teams && !teams.length) return [];
  const data = await graphQL<{ issues: { nodes: unknown[] } }>(
    token,
    `query($filter: IssueFilter!) { issues(first: 10, filter: $filter) {
      nodes { id identifier title url }
    } }`,
    {
      filter: {
        title: { containsIgnoreCase: text },
        ...(teams ? { team: { id: { in: teams } } } : {}),
      },
    },
  );
  return z.array(issue).parse(data.issues.nodes);
}
async function originalFinding(store: PostgresStore, id: string) {
  const finding = await store.get("finding", id);
  return finding.duplicateOf
    ? store.get("finding", finding.duplicateOf)
    : finding;
}

// The team that holds an unconfirmed request, which the project may have left.
// A finding with a linked issue has none.
export async function pendingLinearTeam(
  store: PostgresStore,
  findingId: string,
) {
  const { rows } = await store.query(
    `SELECT a.team_id::text AS team FROM lux_linear_creations a JOIN lux_linear_connections c
     ON c.owner=a.owner AND c.workspace_id=a.workspace_id
     WHERE a.owner=$1 AND a.finding_id=$2 AND a.state<>'linked'
       AND NOT EXISTS(SELECT FROM lux_linear_links WHERE owner=$1 AND finding_id=$2)
       AND NOT EXISTS(SELECT FROM lux_jira_links WHERE owner=$1 AND finding_id=$2)`,
    [store.owner, findingId],
  );
  return rows[0]?.team as string | undefined;
}

export async function linearLink(store: PostgresStore, findingId: string) {
  return savedLink(store, (await originalFinding(store, findingId)).id);
}
async function savedLink(store: PostgresStore, findingId: string) {
  const row = (
    await store.query(
      "SELECT issue_id,issue_identifier,issue_url,issue_state_name,issue_state_type FROM lux_linear_links WHERE owner=$1 AND finding_id=$2",
      [store.owner, findingId],
    )
  ).rows[0];
  return row
    ? {
        id: row.issue_id as string,
        identifier: row.issue_identifier as string,
        url: row.issue_url as string,
        state: row.issue_state_name
          ? {
              name: row.issue_state_name as string,
              type: row.issue_state_type as string,
            }
          : null,
      }
    : null;
}
async function saveLink(
  store: PostgresStore,
  findingId: string,
  value: z.infer<typeof issue>,
  payload?: IssuePayload,
  // This request reserved the finding and Linear has created the issue.
  // Record it even if the finding or its settings changed during the send.
  created = false,
  checkAccess?: () => Promise<void>,
) {
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    await checkAccess?.();
    if (!created)
      await guardIssue(
        store,
        await store.get("finding", findingId),
        "linear",
        payload,
      );
    await store.query(
      `INSERT INTO lux_linear_links(owner,finding_id,issue_id,issue_identifier,issue_url,issue_state_name,issue_state_type)
     VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(owner,finding_id) DO NOTHING`,
      [
        store.owner,
        findingId,
        value.id,
        value.identifier,
        value.url,
        value.state?.name ?? null,
        value.state?.type ?? null,
      ],
    );
    return linearLink(store, findingId);
  });
}
async function anyIssue(store: PostgresStore, id: string) {
  const data = await graphQL<{ issue: unknown }>(
    await accessToken(store),
    "query($id: String!) { issue(id: $id) { id identifier title url state { name type } } }",
    { id },
  );
  ensure(data.issue, "Linear issue not found.", 404);
  return issue.parse(data.issue);
}
// Asks for the issue inside the teams, so the answer is the same for an issue
// in another team and for one that doesn't exist.
async function issueInTeams(store: PostgresStore, id: string, teams: string[]) {
  const data = await graphQL<{ issues: { nodes: unknown[] } }>(
    await accessToken(store),
    `query($filter: IssueFilter!) { issues(first: 1, includeArchived: true, filter: $filter) {
      nodes { id identifier title url state { name type } team { id } }
    } }`,
    { filter: { id: { eq: id }, team: { id: { in: teams } } } },
  );
  const [node] = data.issues.nodes;
  const found = node
    ? issue.extend({ team: z.object({ id: z.string() }) }).parse(node)
    : undefined;
  ensure(
    found && teams.includes(found.team.id),
    "Choose an issue in this project's configured Linear team.",
    403,
  );
  return found;
}
type Hold = <T>(work: () => Promise<T>) => Promise<T>;
export async function linkLinearIssue(
  store: PostgresStore,
  findingId: string,
  input: unknown,
  allowedTeamIds?: string[],
  // Checks who is asking, and keeps the link as it is while the work runs.
  hold: Hold = (work) => store.transaction(work),
  payload?: IssuePayload,
) {
  const { issueId } = linearLinkSchema.parse(input);
  const finding = await originalFinding(store, findingId);
  findingId = finding.id;
  ensure(
    ["confirmed", "suspected"].includes(finding.status),
    "Only reported findings can be linked.",
  );
  const linked = async () => {
    await requireAccountNotDeleted(store);
    const existing = await linearLink(store, findingId);
    if (existing) {
      ensure(
        existing.id === issueId,
        "This finding already has a Linear issue.",
        409,
      );
      return existing;
    }
    const attempt = await store.query(
      "SELECT 1 FROM lux_linear_creations WHERE owner=$1 AND finding_id=$2 AND state='creating' AND created_at>now()-interval '30 seconds'",
      [store.owner, findingId],
    );
    ensure(
      !attempt.rowCount,
      "Issue creation is still in progress. Check again before linking another issue.",
      409,
    );
    // Refuse a project that has chosen a tracker before Linear is asked, so
    // the refusal says nothing about the issue.
    if (!payload) await guardIssue(store, finding, "linear");
  };
  const existing = await hold(linked);
  if (existing) return existing;
  // Linear can be slow, so ask before holding the account again.
  const found = allowedTeamIds
    ? await issueInTeams(store, issueId, allowedTeamIds)
    : await anyIssue(store, issueId);
  ensure(found.id === issueId, "Linear returned another issue.", 409);
  return hold(
    async () =>
      (await linked()) ?? (await saveLink(store, findingId, found, payload)),
  );
}
export async function projectLinearSettings(
  store: PostgresStore,
  projectId: string,
) {
  const [team] = await store.projectRows<{ id: string; name: string }>(
    projectId,
    `WITH route AS (
       SELECT tracker,destination,label,connection FROM lux_issue_routes
       WHERE owner=$1 AND project_id=$2::uuid
     )
     SELECT r.destination AS id,r.label AS name FROM route r
     JOIN lux_linear_connections c ON c.owner=$1 AND c.routing_id::text=r.connection
     WHERE r.tracker='linear'
     UNION ALL
     SELECT d.team_id::text AS id,d.team_name AS name FROM lux_linear_project_defaults d
     JOIN lux_linear_connections c ON c.owner=d.owner AND c.workspace_id=d.workspace_id
     WHERE d.owner=$1 AND d.project_id=$2::uuid AND NOT EXISTS (SELECT FROM route)`,
  );
  return team || null;
}
export async function saveProjectLinear(
  store: PostgresStore,
  projectId: string,
  input: unknown,
) {
  const { teamId } = linearProjectSchema.parse(input);
  ensure(
    !(
      await store.query(
        "SELECT FROM lux_issue_routes WHERE owner=$1 AND project_id=$2",
        [store.owner, projectId],
      )
    ).rowCount,
    "Change the team in Issue tracking.",
    409,
  );
  await store.get("project", projectId);
  await requireAccountNotDeleted(store);
  if (!teamId) {
    await store.query(
      "DELETE FROM lux_linear_project_defaults WHERE owner=$1 AND project_id=$2",
      [store.owner, projectId],
    );
    return null;
  }
  const selected = (await linearTeams(store)).find(
    (value) => value.id === teamId,
  );
  ensure(selected, "Choose a team available to this Linear connection.", 409);
  await store.query(
    `INSERT INTO lux_linear_project_defaults(owner,project_id,workspace_id,team_id,team_name)
     SELECT owner,$2,workspace_id,$3,$4 FROM lux_linear_connections WHERE owner=$1
     ON CONFLICT(owner,project_id) DO UPDATE SET workspace_id=EXCLUDED.workspace_id,team_id=EXCLUDED.team_id,team_name=EXCLUDED.team_name`,
    [store.owner, projectId, teamId, selected.name],
  );
  return projectLinearSettings(store, projectId);
}
export async function findingLinearContext(
  store: PostgresStore,
  findingId: string,
) {
  const finding = await originalFinding(store, findingId);
  const [connection, link, destination, attempt] = await Promise.all([
    linearStatus(store),
    savedLink(store, finding.id),
    projectLinearSettings(store, finding.projectId),
    store.query(
      "SELECT state FROM lux_linear_creations WHERE owner=$1 AND finding_id=$2",
      [store.owner, finding.id],
    ),
  ]);
  return {
    ...connection,
    link,
    destination,
    state: link ? "linked" : attempt.rows[0]?.state || "ready",
  };
}

export const askQueueOwner =
  "Linear has not confirmed this issue yet. Check again or ask the findings queue owner to link it.";
export const linkFromLinear =
  "Linear has not confirmed this issue yet. Check again or link the issue from Linear.";

// The issue that carries this finding's link, or null once Linear has answered
// that the team has none. Anything else is an error, never "not found". An
// archived issue counts. Linear reports a deleted one as archived too.
async function sentIssue(
  store: PostgresStore,
  token: string,
  teamId: string,
  findingId: string,
  otherTeams = false,
) {
  const links = await messageLinks(appOrigin(), "linear", store, [findingId]);
  const search = async (path: string) => {
    const prior = await graphQL<{ issues: { nodes: unknown[] } }>(
      token,
      `query($filter: IssueFilter!) { issues(first: 10, includeArchived: true, filter: $filter) {
          nodes { id identifier title url trashed state { name type } team { id } }
        } }`,
      {
        filter: {
          team: { id: { [otherTeams ? "neq" : "eq"]: teamId } },
          description: {
            contains: path.startsWith("/#")
              ? appOrigin() + path
              : "(" + appOrigin() + path + ")",
          },
        },
      },
    );
    const found = z
      .array(
        issue.extend({
          team: z.object({ id: z.string() }),
          trashed: z.boolean().nullish(),
        }),
      )
      .safeParse(prior.issues.nodes);
    ensure(found.success, "Linear is unavailable. Try again.", 502);
    // Never link an issue from another team, even if Linear returns one.
    return found.data.find(
      ({ team, trashed }) => (team.id !== teamId) === otherTeams && !trashed,
    );
  };
  // An issue carries the address of its time. The current one counts first.
  const sent = await allSettled(links.paths("finding", findingId).map(search));
  return sent.find((value) => value) ?? null;
}
// Looks for the issue while Linear says which teams there still are. A team
// that is gone is reported first.
async function sentIssueInTeam(
  store: PostgresStore,
  teamId: string,
  findingId: string,
  payload?: IssuePayload,
) {
  const token = await accessToken(store);
  const team = linearTeams(store).then((teams) =>
    ensure(
      teams.some(
        (team) => team.id === teamId && (!payload || team.private === true),
      ),
      "This Linear team is no longer available. Choose another team.",
      409,
    ),
  );
  const [, found] = await allSettled([
    team,
    sentIssue(store, token, teamId, findingId),
  ]);
  return { token, found };
}
async function saveSentIssue(
  store: PostgresStore,
  findingId: string,
  found: z.infer<typeof issue>,
  payload?: IssuePayload,
  checkAccess?: () => Promise<void>,
) {
  const linked = await saveLink(
    store,
    findingId,
    found,
    payload,
    false,
    checkAccess,
  );
  await store.query(
    "UPDATE lux_linear_creations SET state='linked' WHERE owner=$1 AND finding_id=$2",
    [store.owner, findingId],
  );
  return linked;
}
// Looks for an unconfirmed issue in the team it was sent to, and never sends
// another. Returns what links it, so a caller can look elsewhere first.
export async function findSentLinearIssue(
  store: PostgresStore,
  findingId: string,
  payload?: IssuePayload,
  // Checks who is asking when the link is saved.
  checkAccess?: () => Promise<void>,
) {
  await requireAccountNotDeleted(store);
  const finding = await store.get("finding", findingId);
  ensure(
    ["confirmed", "suspected"].includes(finding.status),
    "Only reported findings can be sent to Linear.",
  );
  await openPrivateRepository(store, finding.projectId);
  const teamId = await pendingLinearTeam(store, findingId);
  ensure(teamId, "Connect Linear in Settings first.", 409);
  const { found } = await sentIssueInTeam(store, teamId, findingId, payload);
  return (
    found &&
    (() => saveSentIssue(store, findingId, found, payload, checkAccess))
  );
}
// Whether the issue now belongs to another team. Says nothing else about it.
export async function sentIssueLeftTeam(
  store: PostgresStore,
  findingId: string,
) {
  const teamId = await pendingLinearTeam(store, findingId);
  ensure(teamId, "Connect Linear in Settings first.", 409);
  const token = await accessToken(store);
  return !!(await sentIssue(store, token, teamId, findingId, true));
}
export async function recoverLinearIssue(
  store: PostgresStore,
  findingId: string,
  checkAccess: () => Promise<void>,
) {
  const link = await findSentLinearIssue(
    store,
    findingId,
    undefined,
    checkAccess,
  );
  ensure(link, askQueueOwner, 409);
  return link();
}

export async function createLinearIssue(
  store: PostgresStore,
  findingId: string,
  input: unknown,
  allowedTeamId?: string,
  // Checks access in the transaction that reserves the issue.
  checkAccess?: () => Promise<void>,
  payload?: IssuePayload,
) {
  const data = linearCreateSchema.parse(input);
  ensure(
    !allowedTeamId || !data.teamId || data.teamId === allowedTeamId,
    "Use this project's configured Linear team.",
    403,
  );
  const finding = await originalFinding(store, findingId);
  findingId = finding.id;
  ensure(
    ["confirmed", "suspected"].includes(finding.status),
    "Only reported findings can be sent to Linear.",
  );
  await requireAccountNotDeleted(store);
  const existing = await linearLink(store, findingId);
  if (existing) return existing;
  await openPrivateRepository(store, finding.projectId);
  const previousAttempt = await store.query(
    `SELECT a.team_id FROM lux_linear_creations a JOIN lux_linear_connections c
     ON c.owner=a.owner AND c.workspace_id=a.workspace_id WHERE a.owner=$1 AND a.finding_id=$2`,
    [store.owner, findingId],
  );
  const teamId =
    previousAttempt.rows[0]?.team_id ||
    data.teamId ||
    (await projectLinearSettings(store, finding.projectId))?.id;
  ensure(teamId, "Choose a Linear team for this project.", 409);
  ensure(
    !allowedTeamId || teamId === allowedTeamId,
    "Use this project's configured Linear team.",
    403,
  );
  // Recover older creations as well as a provider success whose response was lost.
  const { token, found } = await sentIssueInTeam(
    store,
    teamId,
    findingId,
    payload,
  );
  if (found) return saveSentIssue(store, findingId, found, payload);
  const links = await messageLinks(appOrigin(), "linear", store, [findingId]);
  const marker = links.url("finding", findingId);
  const reservation = await store.transaction(async () => {
    await requireAccountNotDeleted(store);
    await checkAccess?.();
    await guardIssue(store, finding, "linear", payload);
    const link = await linearLink(store, findingId);
    if (link || payload?.pending) return { rowCount: 0 };
    return store.query(
      `INSERT INTO lux_linear_creations(owner,finding_id,workspace_id,team_id,state)
     SELECT owner,$2,workspace_id,$3,'creating' FROM lux_linear_connections WHERE owner=$1
     ON CONFLICT DO NOTHING RETURNING finding_id`,
      [store.owner, findingId, teamId],
    );
  });
  if (!reservation.rowCount) {
    const linked = await linearLink(store, findingId);
    if (linked) return linked;
    const sent = await sentIssue(store, token, teamId, findingId);
    if (sent) return saveSentIssue(store, findingId, sent, payload);
    throw new UserError(allowedTeamId ? askQueueOwner : linkFromLinear, 409);
  }
  const description = payload?.body ?? linearIssueText(finding, marker);
  try {
    const created = await graphQL<{
      issueCreate: { success: boolean; issue: unknown };
    }>(
      token,
      `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier title url state { name type } } } }`,
      {
        input: {
          teamId,
          title: payload?.title ?? findingReportFields(finding).title,
          description,
        },
      },
    );
    if (!created.issueCreate.success && !created.issueCreate.issue) {
      await store.query(
        "DELETE FROM lux_linear_creations WHERE owner=$1 AND finding_id=$2 AND state='creating'",
        [store.owner, findingId],
      );
      throw new UserError(
        "Linear rejected issue creation. Choose a team and try again.",
        422,
      );
    }
    ensure(
      created.issueCreate.success,
      "Linear did not confirm issue creation.",
      502,
    );
    const linked = await saveLink(
      store,
      findingId,
      issue.parse(created.issueCreate.issue),
      payload,
      true,
    );
    await store.query(
      "UPDATE lux_linear_creations SET state='linked' WHERE owner=$1 AND finding_id=$2",
      [store.owner, findingId],
    );
    return linked;
  } catch (cause) {
    if (cause instanceof UserError && cause.status === 422) throw cause;
    await store.query(
      "UPDATE lux_linear_creations SET state='uncertain' WHERE owner=$1 AND finding_id=$2",
      [store.owner, findingId],
    );
    throw new UserError(
      "Linear has not confirmed this issue yet. Check again before creating another ticket.",
      409,
      { cause },
    );
  }
}

export function linearIssueText(finding: Finding, marker: string) {
  const safe = findingReportFields(finding);
  return [
    `[Lux finding](${marker})`,
    `Verification: ${safe.verification || "Reproduced during testing"}`,
    ...(finding.impact ? [`Impact: ${safe.impact}`] : []),
    `Surface: ${safe.surface}`,
    `Expected: ${safe.expected}`,
    `Actual: ${safe.actual}`,
    `Steps: ${safe.steps}`,
    ...(safe.rootCause ? [`Root cause: ${safe.rootCause}`] : []),
    ...(safe.sourceCode
      ? [`Code:\n\n${safe.sourceCode.map(({ url }) => url).join("\n\n")}`]
      : []),
    ...(safe.suggestedFix ? [`Suggested fix: ${safe.suggestedFix}`] : []),
    ...(safe.note ? [`Team note: ${safe.note}`] : []),
  ].join("\n\n");
}
