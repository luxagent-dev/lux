import { requireAccountNotDeleted } from "./account-status.ts";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { appOrigin } from "./agent-oauth.ts";
import { ensure, UserError } from "./domain.ts";
import { PostgresStore } from "./postgres.ts";
import { seal, unseal } from "./secrets.ts";
import { findingReportFields } from "./finding-report.ts";

const oauthToken = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
});
const issue = z.object({
  id: z.string().uuid(),
  identifier: z.string(),
  title: z.string(),
  url: z
    .string()
    .url()
    .refine((value) => {
      const url = new URL(value);
      return url.protocol === "https:" && url.hostname === "linear.app";
    }),
});
const team = z.object({
  id: z.string().uuid(),
  name: z.string(),
  key: z.string(),
});
const createInput = z.object({ teamId: z.string().uuid() }).strict();
const linkInput = z.object({ issueId: z.string().uuid() }).strict();

function clientId() {
  const value = process.env.LINEAR_CLIENT_ID;
  ensure(value, "Set LINEAR_CLIENT_ID to connect Linear.", 503);
  return value;
}
export function linearCallback() {
  return `${appOrigin()}/api/integrations/linear/callback`;
}
export function linearAuthorization(owner: string, findingId?: string) {
  if (findingId) findingId = z.string().uuid().parse(findingId);
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const url = new URL("https://linear.app/oauth/authorize");
  url.search = new URLSearchParams({
    client_id: clientId(),
    redirect_uri: linearCallback(),
    response_type: "code",
    scope: "read,issues:create",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "consent",
  }).toString();
  const cookie = seal(
    JSON.stringify({
      owner,
      state,
      verifier,
      findingId,
      expires: Date.now() + 600000,
    }),
    "linear-oauth-state",
  );
  return { url: url.toString(), cookie };
}
export function linearOAuthState(cookie: string, owner: string, state: string) {
  let decoded: unknown;
  try {
    decoded = JSON.parse(unseal(cookie, "linear-oauth-state"));
  } catch {
    throw new UserError("Linear connection expired. Try again.", 400);
  }
  const parsed = z
    .object({
      owner: z.string(),
      state: z.string(),
      verifier: z.string(),
      findingId: z.string().uuid().optional(),
      expires: z.number(),
    })
    .safeParse(decoded);
  ensure(parsed.success, "Linear connection expired. Try again.");
  const value = parsed.data;
  ensure(
    value.owner === owner &&
      value.state === state &&
      value.expires > Date.now(),
    "Linear connection expired. Try again.",
  );
  return { verifier: value.verifier, findingId: value.findingId };
}
async function tokenRequest(body: URLSearchParams) {
  const response = await fetch("https://api.linear.app/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(12000),
  });
  ensure(response.ok, "Linear could not complete the connection.", 502);
  return oauthToken.parse(await response.json());
}
async function graphQL<T>(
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
      `INSERT INTO lux_linear_connections(owner,workspace_id,workspace_name,access_box,refresh_box,expires_at)
     VALUES($1,$2,$3,$4,$5,$6)
     ON CONFLICT(owner) DO UPDATE SET workspace_id=$2,workspace_name=$3,access_box=$4,
       refresh_box=$5,expires_at=$6,updated_at=now()`,
      [
        store.owner,
        workspace.id,
        workspace.name,
        seal(token.access_token, `${store.owner}:linear:access`),
        seal(token.refresh_token, `${store.owner}:linear:refresh`),
        new Date(Date.now() + token.expires_in * 1000),
      ],
    );
  });
  return workspace;
}
async function accessToken(store: PostgresStore) {
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    const row = (
      await store.query(
        "SELECT access_box,refresh_box,expires_at FROM lux_linear_connections WHERE owner=$1",
        [store.owner],
      )
    ).rows[0];
    ensure(row, "Connect Linear in Settings first.", 409);
    if (new Date(row.expires_at).getTime() > Date.now() + 60000)
      return unseal(row.access_box, `${store.owner}:linear:access`);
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
    } catch {
      throw new UserError("Reconnect Linear in Settings.", 409);
    }
    await store.query(
      "UPDATE lux_linear_connections SET access_box=$2,refresh_box=$3,expires_at=$4,updated_at=now() WHERE owner=$1",
      [
        store.owner,
        seal(token.access_token, `${store.owner}:linear:access`),
        seal(token.refresh_token, `${store.owner}:linear:refresh`),
        new Date(Date.now() + token.expires_in * 1000),
      ],
    );
    return token.access_token;
  });
}
export async function linearStatus(store: PostgresStore) {
  const row = (
    await store.query(
      "SELECT workspace_name FROM lux_linear_connections WHERE owner=$1",
      [store.owner],
    )
  ).rows[0];
  return {
    connected: Boolean(row),
    workspace: row?.workspace_name as string | undefined,
  };
}
export async function disconnectLinear(store: PostgresStore) {
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    const row = (
      await store.query(
        "SELECT access_box,refresh_box FROM lux_linear_connections WHERE owner=$1",
        [store.owner],
      )
    ).rows[0];
    ensure(row, "Linear is not connected.", 404);
    const results = await Promise.all(
      (["access", "refresh"] as const).map((kind) =>
        fetch("https://api.linear.app/oauth/revoke", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            token: unseal(row[`${kind}_box`], `${store.owner}:linear:${kind}`),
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
    await store.query("DELETE FROM lux_linear_connections WHERE owner=$1", [
      store.owner,
    ]);
    return { connected: false };
  });
}
export async function linearTeams(store: PostgresStore) {
  const data = await graphQL<{ teams: { nodes: unknown[] } }>(
    await accessToken(store),
    "query { teams(first: 100) { nodes { id name key } } }",
  );
  return z.array(team).parse(data.teams.nodes);
}
export async function linearIssues(store: PostgresStore, query: string) {
  const text = z.string().trim().min(3).max(100).parse(query);
  const data = await graphQL<{ issues: { nodes: unknown[] } }>(
    await accessToken(store),
    `query($text: String!) { issues(first: 10, filter: { title: { containsIgnoreCase: $text } }) {
      nodes { id identifier title url }
    } }`,
    { text },
  );
  return z.array(issue).parse(data.issues.nodes);
}
export async function linearLink(store: PostgresStore, findingId: string) {
  await store.get("finding", findingId);
  const row = (
    await store.query(
      "SELECT issue_id,issue_identifier,issue_url FROM lux_linear_links WHERE owner=$1 AND finding_id=$2",
      [store.owner, findingId],
    )
  ).rows[0];
  return row
    ? { id: row.issue_id, identifier: row.issue_identifier, url: row.issue_url }
    : null;
}
async function saveLink(
  store: PostgresStore,
  findingId: string,
  value: z.infer<typeof issue>,
) {
  await store.query(
    `INSERT INTO lux_linear_links(owner,finding_id,issue_id,issue_identifier,issue_url)
     VALUES($1,$2,$3,$4,$5) ON CONFLICT(owner,finding_id) DO NOTHING`,
    [store.owner, findingId, value.id, value.identifier, value.url],
  );
  return linearLink(store, findingId);
}
export async function linkLinearIssue(
  store: PostgresStore,
  findingId: string,
  input: unknown,
) {
  const { issueId } = linkInput.parse(input);
  const finding = await store.get("finding", findingId);
  ensure(
    finding.status === "confirmed",
    "Only confirmed findings can be linked.",
  );
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    ensure(
      !(await linearLink(store, findingId)),
      "This finding already has a Linear issue.",
      409,
    );
    const data = await graphQL<{ issue: unknown }>(
      await accessToken(store),
      "query($id: String!) { issue(id: $id) { id identifier title url } }",
      { id: issueId },
    );
    ensure(data.issue, "Linear issue not found.", 404);
    return saveLink(store, findingId, issue.parse(data.issue));
  });
}
export async function createLinearIssue(
  store: PostgresStore,
  findingId: string,
  input: unknown,
) {
  const { teamId } = createInput.parse(input);
  const finding = await store.get("finding", findingId);
  ensure(
    finding.status === "confirmed",
    "Only confirmed findings can be sent to Linear.",
  );
  const safe = findingReportFields(finding);
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    const existing = await linearLink(store, findingId);
    if (existing) return existing;
    const token = await accessToken(store);
    const marker = `${appOrigin()}/#finding/${findingId}`;
    const prior = await graphQL<{ issues: { nodes: unknown[] } }>(
      token,
      `query($marker: String!) { issues(first: 1, filter: { description: { contains: $marker } }) {
        nodes { id identifier title url }
      } }`,
      { marker },
    );
    if (prior.issues.nodes.length)
      return saveLink(store, findingId, issue.parse(prior.issues.nodes[0]));
    const description = [
      `Lux finding: ${marker}`,
      `Surface: ${safe.surface}`,
      `Expected: ${safe.expected}`,
      `Actual: ${safe.actual}`,
      `Steps: ${safe.steps}`,
      `Verification: ${safe.verification || "Confirmed by Lux"}`,
    ].join("\n\n");
    const created = await graphQL<{
      issueCreate: { success: boolean; issue: unknown };
    }>(
      token,
      `mutation($input: IssueCreateInput!) { issueCreate(input: $input) {
        success issue { id identifier title url }
      } }`,
      { input: { teamId, title: safe.title, description } },
    );
    ensure(
      created.issueCreate.success,
      "Linear did not create the issue.",
      502,
    );
    return saveLink(store, findingId, issue.parse(created.issueCreate.issue));
  });
}
