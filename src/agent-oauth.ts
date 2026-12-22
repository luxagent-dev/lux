import { requireAccountNotDeleted } from "./account-status.ts";
import { isOperator } from "./account-allowances.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as z from "zod";
import { fullUrl } from "./http-url.ts";
import { digest, seal, unseal } from "./secrets.ts";
import { database, PostgresStore } from "./postgres.ts";
import { recordCredentialUse, scopes } from "./customer-permissions.ts";
import { asBookkeeping } from "./dispatch-pacing.ts";
import { ensure, UserError } from "./domain.ts";
import { recordRequestFailure } from "./observability.ts";
import { log } from "./operational-logs.ts";
import type { CustomerAccess } from "./customer-access.ts";

export class OAuthError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
function requireOAuth(
  value: unknown,
  code: string,
  message: string,
): asserts value {
  if (!value) throw new OAuthError(code, message);
}
export function appOrigin() {
  const url = new URL(process.env.APP_ORIGIN || "");
  ensure(
    !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === "/" &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))),
    "Set APP_ORIGIN to the public Lux origin.",
    503,
  );
  return url.origin;
}
export const oauthScopes = scopes.map((scope) => `lux:${scope}`);
export const OAUTH_CONNECTION_DAYS = 90;
export function resourceMetadata(path = "/mcp") {
  return {
    resource: `${appOrigin()}${path}`,
    authorization_servers: [appOrigin()],
    scopes_supported: oauthScopes.filter((scope) => scope !== "lux:observe"),
    bearer_methods_supported: ["header"],
    resource_name: "Lux",
  };
}
export function authorizationMetadata() {
  const origin = appOrigin();
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: oauthScopes,
    authorization_response_iss_parameter_supported: true,
  };
}
const redirectSchema = fullUrl.max(2048).refine((value) => {
  const url = new URL(value);
  return (
    !url.username &&
    !url.password &&
    !url.hash &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  );
});
const clientSchema = z.object({
  client_name: z.string().trim().min(1).max(100).default("Agent application"),
  redirect_uris: z.array(redirectSchema).min(1).max(3),
  token_endpoint_auth_method: z.literal("none").default("none"),
  grant_types: z
    .array(z.enum(["authorization_code", "refresh_token"]))
    .min(1)
    .refine((values) => values.includes("authorization_code"))
    .default(["authorization_code"]),
  response_types: z.array(z.literal("code")).length(1).default(["code"]),
  scope: z.string().max(200).optional(),
});
function permissions(value: string | undefined) {
  const selected =
    value === undefined
      ? // Workspace administration and billing are granted only on request.
        oauthScopes.filter(
          (scope) =>
            !["lux:observe", "lux:admin", "lux:billing"].includes(scope),
        )
      : value.split(" ").filter(Boolean);
  requireOAuth(
    selected.length && selected.every((scope) => oauthScopes.includes(scope)),
    "invalid_scope",
    "Request only the listed Lux permissions.",
  );
  return [...new Set(selected)].map((scope) => scope.slice(4));
}
function pack(value: unknown, purpose: string) {
  return Buffer.from(
    seal(JSON.stringify(value), `${appOrigin()}:${purpose}`),
    "base64",
  ).toString("base64url");
}
function unpack(value: string, purpose: string): unknown {
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value)
    throw new Error("Invalid encoding.");
  return JSON.parse(
    unseal(decoded.toString("base64"), `${appOrigin()}:${purpose}`),
  );
}
export function registerClient(input: unknown) {
  const parsed = clientSchema.safeParse(input);
  requireOAuth(
    parsed.success,
    "invalid_client_metadata",
    "Use a public client with HTTPS or local callback URLs and PKCE.",
  );
  const client = {
    ...parsed.data,
    scope: permissions(parsed.data.scope)
      .map((scope) => `lux:${scope}`)
      .join(" "),
  };
  const encoded = pack(client, "oauth-client");
  requireOAuth(
    encoded.length <= 12000,
    "invalid_client_metadata",
    "Use shorter callback URLs or fewer callback URLs.",
  );
  // Authenticated, self-contained registrations allocate no anonymous database rows.
  return {
    ...client,
    client_id: `lux_client_${encoded}`,
    client_id_issued_at: Math.floor(Date.now() / 1000),
  };
}
export function registeredClient(id: string) {
  try {
    if (!/^lux_client_[A-Za-z0-9_-]{1,12000}$/.test(id)) throw new Error();
    return clientSchema.parse(unpack(id.slice(11), "oauth-client"));
  } catch {
    throw new OAuthError(
      "invalid_client",
      "Register the agent application again.",
    );
  }
}
export function uniqueParameters(params: URLSearchParams) {
  for (const key of params.keys())
    requireOAuth(
      params.getAll(key).length === 1,
      "invalid_request",
      "Do not repeat request fields.",
    );
  return Object.fromEntries(params);
}
export function authorizationRequest(params: URLSearchParams) {
  const input = uniqueParameters(params);
  const client = registeredClient(input.client_id || "");
  requireOAuth(
    client.redirect_uris.includes(input.redirect_uri || ""),
    "invalid_request",
    "The callback URL is not registered.",
  );
  requireOAuth(
    input.response_type === "code",
    "unsupported_response_type",
    "Use the authorization code flow.",
  );
  requireOAuth(
    input.code_challenge_method === "S256" &&
      /^[A-Za-z0-9_-]{43}$/.test(input.code_challenge || ""),
    "invalid_request",
    "Use PKCE with S256.",
  );
  requireOAuth(
    [`${appOrigin()}/mcp`, `${appOrigin()}/api/v1`].includes(
      input.resource || "",
    ),
    "invalid_target",
    "Request the Lux MCP or customer API resource.",
  );
  requireOAuth(
    !input.state || input.state.length <= 2048,
    "invalid_request",
    "State is too long.",
  );
  const selected = permissions(input.scope ?? client.scope);
  const permitted = permissions(client.scope);
  requireOAuth(
    selected.every((scope) => permitted.includes(scope)),
    "invalid_scope",
    "The client is not registered for these permissions.",
  );
  return {
    clientId: input.client_id!,
    name: client.client_name,
    redirect: input.redirect_uri!,
    challenge: input.code_challenge!,
    resource: input.resource!,
    scopes: selected,
    state: input.state,
  };
}
type Authorization = ReturnType<typeof authorizationRequest>;
export function consentTicket(owner: string, authorization: Authorization) {
  return pack(
    { owner, authorization, nonce: randomUUID(), expires: Date.now() + 600000 },
    "oauth-consent",
  );
}
export function readConsent(ticket: string, owner: string): Authorization {
  try {
    if (ticket.length > 24000) throw new Error();
    const value = unpack(ticket, "oauth-consent") as {
      owner: string;
      authorization: Authorization;
      expires: number;
    };
    if (value.owner !== owner || value.expires <= Date.now()) throw new Error();
    return value.authorization;
  } catch {
    throw new OAuthError(
      "invalid_request",
      "This connection request expired. Start again from your agent application.",
    );
  }
}
export function authorizationRedirect(
  authorization: Authorization,
  result: { code: string } | { error: string },
) {
  const url = new URL(authorization.redirect);
  for (const [key, value] of Object.entries(result))
    url.searchParams.set(key, value);
  if (authorization.state !== undefined)
    url.searchParams.set("state", authorization.state);
  url.searchParams.set("iss", appOrigin());
  return url.toString();
}
export async function approveConnection(store: PostgresStore, ticket: string) {
  const authorization = readConsent(ticket, store.owner);
  requireOAuth(
    !authorization.scopes.includes("observe") || isOperator(store.owner),
    "access_denied",
    "Operator access is required for platform logs.",
  );
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    await store.query(
      "DELETE FROM lux_agent_connections WHERE owner=$1 AND expires_at<=now()",
      [store.owner],
    );
    const recent = await store.query(
      "SELECT count(*)::int AS n FROM lux_agent_connections WHERE owner=$1 AND created_at>now()-interval '1 day'",
      [store.owner],
    );
    requireOAuth(
      recent.rows[0].n < 100,
      "access_denied",
      "The daily connection limit was reached. Try again tomorrow.",
    );
    const count = await store.query(
      "SELECT count(*)::int AS n FROM lux_agent_connections WHERE owner=$1 AND revoked_at IS NULL AND (code_used OR code_expires_at>now())",
      [store.owner],
    );
    requireOAuth(
      count.rows[0].n < 20,
      "access_denied",
      "Disconnect an agent application before adding another.",
    );
    const code = randomBytes(32).toString("base64url");
    const result = await store.query(
      `INSERT INTO lux_agent_connections
      (id,owner,name,client_hash,redirect_uri,resource,scopes,consent_hash,code_hash,challenge,code_expires_at,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now()+interval '5 minutes',now()+$11*interval '1 day')
      ON CONFLICT(consent_hash) DO NOTHING RETURNING id`,
      [
        randomUUID(),
        store.owner,
        authorization.name,
        digest(authorization.clientId),
        authorization.redirect,
        authorization.resource,
        authorization.scopes,
        digest(ticket),
        digest(code),
        authorization.challenge,
        OAUTH_CONNECTION_DAYS,
      ],
    );
    requireOAuth(
      result.rowCount,
      "invalid_request",
      "This connection request was already used.",
    );
    return authorizationRedirect(authorization, { code });
  });
}
function refreshConnection(token: string) {
  try {
    if (!token.startsWith("lux_refresh_") || token.length > 200)
      throw new Error();
    return z
      .object({ id: z.string().uuid() })
      .parse(unpack(token.slice(12), "oauth-refresh")).id;
  } catch {
    throw new OAuthError("invalid_grant", "The refresh token is invalid.");
  }
}
export async function exchangeToken(
  input: Record<string, string>,
  verifyAccount: (owner: string) => Promise<unknown>,
) {
  const client = registeredClient(input.client_id || "");
  requireOAuth(
    !input.client_secret,
    "invalid_client",
    "Use a public client with PKCE.",
  );
  const refresh = input.grant_type === "refresh_token";
  requireOAuth(
    refresh || input.grant_type === "authorization_code",
    "unsupported_grant_type",
    "Use an authorization code or refresh token.",
  );
  requireOAuth(
    client.grant_types.includes(
      refresh ? "refresh_token" : "authorization_code",
    ),
    "unauthorized_client",
    "The client is not registered for this grant type.",
  );
  const secret = refresh ? input.refresh_token : input.code;
  requireOAuth(
    secret && secret.length <= 200,
    "invalid_grant",
    "The code or refresh token is invalid.",
  );
  const hash = digest(secret);
  const result = await database().query(
    refresh
      ? "SELECT owner,id FROM lux_agent_connections WHERE id=$1"
      : "SELECT owner,id FROM lux_agent_connections WHERE code_hash=$1",
    [refresh ? refreshConnection(secret) : hash],
  );
  const found = result.rows[0];
  requireOAuth(found, "invalid_grant", "The code or refresh token is invalid.");
  try {
    await verifyAccount(found.owner);
  } catch (error) {
    if (error instanceof UserError && [401, 403].includes(error.status))
      throw new OAuthError("invalid_grant", "Account access is disabled.");
    throw error;
  }
  const store = new PostgresStore(found.owner);
  // Do not throw inside the transaction after detecting replay: revocation must commit.
  const tokens = await store.transaction(async () => {
    await requireAccountNotDeleted(store);
    const connection = (
      await store.query(
        "SELECT *,expires_at>now() AS active,code_expires_at>now() AS code_active FROM lux_agent_connections WHERE id=$1 FOR UPDATE",
        [found.id],
      )
    ).rows[0];
    requireOAuth(
      connection && connection.client_hash === digest(input.client_id!),
      "invalid_grant",
      "The code or refresh token is invalid.",
    );
    requireOAuth(
      connection.active && !connection.revoked_at,
      "invalid_grant",
      "This connection expired or was disconnected.",
    );
    requireOAuth(
      input.resource === connection.resource,
      "invalid_target",
      "Use the resource from the connection request.",
    );
    let selected: string[] = connection.scopes;
    if (refresh) {
      if (connection.refresh_hash !== hash) {
        await store.query(
          "UPDATE lux_agent_connections SET revoked_at=now() WHERE id=$1",
          [found.id],
        );
        return null;
      }
      if (input.scope !== undefined) {
        selected = permissions(input.scope);
        requireOAuth(
          selected.every((scope) => connection.scopes.includes(scope)),
          "invalid_scope",
          "A refresh cannot add permissions.",
        );
      }
    } else {
      requireOAuth(
        connection.code_hash === hash && connection.code_active,
        "invalid_grant",
        "The authorization code expired or was used.",
      );
      requireOAuth(
        input.redirect_uri === connection.redirect_uri,
        "invalid_grant",
        "The callback URL does not match.",
      );
      requireOAuth(
        /^[A-Za-z0-9._~-]{43,128}$/.test(input.code_verifier || "") &&
          createHash("sha256")
            .update(input.code_verifier!)
            .digest("base64url") === connection.challenge,
        "invalid_grant",
        "PKCE verification failed.",
      );
      if (connection.code_used) {
        await store.query(
          "UPDATE lux_agent_connections SET revoked_at=now() WHERE id=$1",
          [found.id],
        );
        return null;
      }
    }
    const access = `lux_oauth_${randomBytes(32).toString("base64url")}`;
    // The authenticated connection ID identifies stale refresh tokens without
    // adding a database row for each refresh. Only the current hash is accepted.
    const nextRefresh = client.grant_types.includes("refresh_token")
      ? `lux_refresh_${pack({ id: found.id, nonce: randomBytes(16).toString("base64url") }, "oauth-refresh")}`
      : undefined;
    await store.query(
      `UPDATE lux_agent_connections SET code_used=true,access_hash=$2,
      access_expires_at=LEAST(now()+interval '15 minutes',expires_at),refresh_hash=$3,scopes=$4 WHERE id=$1`,
      [
        found.id,
        digest(access),
        nextRefresh ? digest(nextRefresh) : null,
        selected,
      ],
    );
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.max(
        0,
        Math.min(
          900,
          Math.floor(
            (new Date(connection.expires_at).getTime() - Date.now()) / 1000,
          ),
        ),
      ),
      ...(nextRefresh ? { refresh_token: nextRefresh } : {}),
      scope: selected.map((scope) => `lux:${scope}`).join(" "),
    };
  });
  requireOAuth(
    tokens,
    "invalid_grant",
    "A code or refresh token was reused. Connect the agent application again.",
  );
  return tokens;
}
export async function authenticateOAuth(
  request: Request,
): Promise<CustomerAccess> {
  const token = request.headers
    .get("authorization")
    ?.match(/^Bearer +(lux_oauth_[A-Za-z0-9_-]{43})$/i)?.[1];
  ensure(
    token,
    "This Lux connection expired or was disconnected. Reconnect Lux in your agent's connector settings.",
    401,
  );
  const path = new URL(request.url).pathname;
  const resource = `${appOrigin()}${path === "/mcp" ? "/mcp" : "/api/v1"}`;
  // The use time is bookkeeping: checking a connection is not new work.
  const result = await asBookkeeping(() =>
    database().query(
      `WITH credential AS (
      SELECT id,owner,scopes,last_used_at FROM lux_agent_connections
      WHERE access_hash=$1 AND resource=$2 AND revoked_at IS NULL AND expires_at>now() AND access_expires_at>now()
    ), ${recordCredentialUse("lux_agent_connections")}
    SELECT id,owner,scopes FROM credential`,
      [digest(token), resource],
    ),
  );
  ensure(
    result.rows[0],
    "This Lux connection expired or was disconnected. Reconnect Lux in your agent's connector settings.",
    401,
  );
  return { ...result.rows[0], kind: "oauth" };
}
export async function revokeOAuth(input: Record<string, string>) {
  registeredClient(input.client_id || "");
  requireOAuth(!input.client_secret, "invalid_client", "Use a public client.");
  requireOAuth(
    input.token && input.token.length <= 200,
    "invalid_request",
    "Supply a token to revoke.",
  );
  let connectionId: string | null = null;
  try {
    connectionId = refreshConnection(input.token);
  } catch {
    /* Unknown tokens also return success under RFC 7009. */
  }
  await database().query(
    `UPDATE lux_agent_connections SET revoked_at=COALESCE(revoked_at,now())
    WHERE client_hash=$1 AND (access_hash=$2 OR id=$3)`,
    [digest(input.client_id!), digest(input.token), connectionId],
  );
}
export function oauthResponse(body: unknown, status = 200) {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
export function oauthFailure(error: unknown) {
  if (!recordRequestFailure(error)) log.error("Agent connection failed", error);
  if (error instanceof UserError && error.status < 500)
    error = new OAuthError(
      error.status === 403 ? "access_denied" : "invalid_request",
      error.message,
      error.status,
    );
  return oauthResponse(
    error instanceof OAuthError
      ? { error: error.code, error_description: error.message }
      : {
          error: "server_error",
          error_description: "Lux could not complete the connection request.",
        },
    error instanceof OAuthError ? error.status : 503,
  );
}
export function authChallenge(request: Request, response: Response) {
  if (response.status === 401)
    response.headers.set(
      "WWW-Authenticate",
      `Bearer resource_metadata="${appOrigin()}/.well-known/oauth-protected-resource${new URL(request.url).pathname === "/mcp" ? "/mcp" : "/api/v1"}"` +
        // RFC 6750: label a rejected token so the client refreshes or signs
        // in again. A request without a token gets no error label.
        (request.headers.get("authorization")
          ? `, error="invalid_token", error_description="The access token is invalid, expired, or revoked"`
          : ""),
    );
  return response;
}
