import {
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import * as z from "zod";
import { ensure, UserError } from "./domain.ts";

// Single sign-on for a self-hosted server through an OpenID Connect identity
// provider, such as Okta, Microsoft Entra ID, Google Workspace or Keycloak.
//
// This module speaks the protocol only: the authorization code flow with
// PKCE, state and nonce, then ID token checks. local-accounts.ts decides who
// a verified identity is on this server.
//
// Settings: LUX_OIDC_ISSUER, LUX_OIDC_CLIENT_ID, LUX_OIDC_CLIENT_SECRET, and
// LUX_OIDC_NAME for the button. LUX_REQUIRE_SSO turns off password sign-in
// for everyone but the server owner. An identity provider whose certificate
// comes from an internal certificate authority needs NODE_EXTRA_CA_CERTS.

export const SSO_FLOW_COOKIE = "lux_sso";
export const SSO_CALLBACK_PATH = "/sso/callback";
const FLOW_MINUTES = 10;
const DISCOVERY_HOURS = 1;
const REQUEST_TIMEOUT_MS = 10000;

export interface SsoSettings {
  issuer: string;
  clientId: string;
  clientSecret: string;
  // The identity provider's name, shown on the sign-in button.
  name: string;
  // Only the server owner may sign in with a password.
  required: boolean;
}

export const SSO_SETTING_NAMES = [
  "LUX_OIDC_ISSUER",
  "LUX_OIDC_CLIENT_ID",
  "LUX_OIDC_CLIENT_SECRET",
] as const;

// What's wrong with the single sign-on settings, if anything. An empty list
// also means single sign-on is off.
export function ssoSettingProblems(env = process.env) {
  const named = SSO_SETTING_NAMES.filter((name) => env[name]);
  const problems: string[] = [];
  if (named.length || env.LUX_REQUIRE_SSO === "true")
    for (const name of SSO_SETTING_NAMES)
      if (!env[name]) problems.push(`${name} is not set.`);
  if (env.LUX_OIDC_ISSUER) {
    const issuer = URL.parse(env.LUX_OIDC_ISSUER);
    if (issuer?.protocol !== "https:")
      problems.push("LUX_OIDC_ISSUER must be an https:// address.");
  }
  if (env.LUX_REQUIRE_SSO && !["true", "false"].includes(env.LUX_REQUIRE_SSO))
    problems.push('LUX_REQUIRE_SSO must be "true" or "false".');
  return problems;
}

// The settings, or undefined when this server has no single sign-on.
export function ssoSettings(env = process.env): SsoSettings | undefined {
  if (!env.LUX_OIDC_ISSUER && env.LUX_REQUIRE_SSO !== "true") return;
  const problems = ssoSettingProblems(env);
  ensure(
    !problems.length,
    `Single sign-on is set up wrong. ${problems[0]}`,
    503,
  );
  return {
    issuer: env.LUX_OIDC_ISSUER!.replace(/\/$/, ""),
    clientId: env.LUX_OIDC_CLIENT_ID!,
    clientSecret: env.LUX_OIDC_CLIENT_SECRET!,
    name: (env.LUX_OIDC_NAME || "").trim().slice(0, 40) || "single sign-on",
    required: env.LUX_REQUIRE_SSO === "true",
  };
}

export function requireSsoSettings() {
  const settings = ssoSettings();
  ensure(settings, "This server doesn't use single sign-on.", 404);
  return settings;
}

const redirectUri = () => `${process.env.APP_ORIGIN}${SSO_CALLBACK_PATH}`;

// --- The identity provider's published configuration --------------------------

const providerConfiguration = z.object({
  issuer: z.string(),
  authorization_endpoint: z.url(),
  token_endpoint: z.url(),
  jwks_uri: z.url(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
});

interface Provider {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  keys: ReturnType<typeof createRemoteJWKSet>;
  // client_secret_basic unless the provider only takes client_secret_post.
  secretInBody: boolean;
}

let cached:
  | { issuer: string; expires: number; provider: Promise<Provider> }
  | undefined;

async function discover(issuer: string): Promise<Provider> {
  const response = await fetch(`${issuer}/.well-known/openid-configuration`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok)
    throw new Error(`Identity provider discovery returned ${response.status}.`);
  const config = providerConfiguration.parse(await response.json());
  // The issuer names itself exactly as configured, so tokens from any other
  // issuer are refused (OpenID Connect Discovery, section 4.3).
  if (config.issuer.replace(/\/$/, "") !== issuer)
    throw new Error("The identity provider names a different issuer.");
  const methods = config.token_endpoint_auth_methods_supported;
  return {
    issuer: config.issuer,
    authorizationEndpoint: config.authorization_endpoint,
    tokenEndpoint: config.token_endpoint,
    keys: createRemoteJWKSet(new URL(config.jwks_uri), {
      timeoutDuration: REQUEST_TIMEOUT_MS,
    }),
    secretInBody:
      !!methods &&
      !methods.includes("client_secret_basic") &&
      methods.includes("client_secret_post"),
  };
}

// The provider configuration, read at most once an hour. A failed read is
// not kept, so the next sign-in tries again.
function provider(settings: SsoSettings) {
  const now = Date.now();
  if (cached?.issuer === settings.issuer && cached.expires > now)
    return cached.provider;
  const entry = {
    issuer: settings.issuer,
    expires: now + DISCOVERY_HOURS * 3600000,
    provider: discover(settings.issuer),
  };
  cached = entry;
  entry.provider.catch(() => {
    entry.expires = 0;
  });
  return entry.provider;
}

// --- The signed flow cookie -----------------------------------------------------

// What the browser carries between leaving for the identity provider and
// coming back. It is signed, so only this server can have made it.
interface Flow {
  state: string;
  nonce: string;
  verifier: string;
  returnPath: string;
  expires: number;
}

function flowKey() {
  const secret = process.env.LUX_ENCRYPTION_KEY;
  ensure(secret, "LUX_ENCRYPTION_KEY is required to sign in.", 503);
  return Buffer.from(hkdfSync("sha256", secret, "", "lux sso flow", 32));
}

const flowMac = (body: string) =>
  createHmac("sha256", flowKey()).update(body).digest("base64url");

function sealFlow(flow: Flow) {
  const body = Buffer.from(JSON.stringify(flow)).toString("base64url");
  return `${body}.${flowMac(body)}`;
}

function openFlow(value: string | undefined, now = Date.now()) {
  const [body, signature, extra] = (value || "").split(".");
  if (!body || !signature || extra !== undefined) return;
  const expected = Buffer.from(flowMac(body));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    return;
  const flow = JSON.parse(Buffer.from(body, "base64url").toString()) as Flow;
  return flow.expires > now ? flow : undefined;
}

const random = () => randomBytes(32).toString("base64url");

// Where a sign-in was headed, while its flow cookie is still valid.
export const ssoReturnPath = (flowCookie: string | undefined) =>
  openFlow(flowCookie)?.returnPath ?? "/";

// --- Starting and finishing sign-in ---------------------------------------------

export interface SsoStart {
  // Where the browser goes to sign in with the identity provider.
  url: string;
  // The flow cookie to set for SSO_CALLBACK_PATH.
  cookie: { value: string; maxAge: number };
}

export async function startSso(returnPath: string): Promise<SsoStart> {
  const settings = requireSsoSettings();
  const found = await provider(settings);
  const flow: Flow = {
    state: random(),
    nonce: random(),
    verifier: random(),
    returnPath,
    expires: Date.now() + FLOW_MINUTES * 60000,
  };
  const url = new URL(found.authorizationEndpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: settings.clientId,
    redirect_uri: redirectUri(),
    scope: "openid email profile",
    state: flow.state,
    nonce: flow.nonce,
    code_challenge: createHash("sha256")
      .update(flow.verifier)
      .digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  return {
    url: url.href,
    cookie: { value: sealFlow(flow), maxAge: FLOW_MINUTES * 60 },
  };
}

// A person the identity provider vouches for.
export interface SsoIdentity {
  issuer: string;
  subject: string;
  // Present only when the identity provider has verified the address.
  email: string;
  returnPath: string;
}

// Reasons a sign-in can fail, each with a message on the sign-in page. Other
// failures show a general message and are logged.
export const SSO_FAILURES = {
  failed:
    "Single sign-on didn't work. Try again in a minute, or ask the server owner.",
  expired: "Sign-in took too long. Try again.",
  refused: "Single sign-on was cancelled or refused. Try again.",
  unverified:
    "Your identity provider didn't confirm your email address. Ask your administrator to confirm it, then try again.",
  "no-account":
    "There's no account for this address on this server. Ask the server owner for an invitation, then open its link.",
  "other-address":
    "This invitation is for a different email address. Sign in to your identity provider with that address, or ask for a new invitation.",
  "other-account":
    "This email address is linked to a different single sign-on account. Ask the server owner for help.",
  "password-only":
    "This server doesn't use single sign-on. Sign in with your email and password.",
} as const;
export type SsoFailure = keyof typeof SSO_FAILURES;

export class SsoError extends UserError {
  readonly reason: SsoFailure;
  constructor(reason: SsoFailure) {
    super(SSO_FAILURES[reason], 401);
    this.reason = reason;
  }
}

const tokenResponse = z.object({ id_token: z.string() });

// Checks the identity provider's answer and returns who signed in.
export async function finishSso(
  query: URLSearchParams,
  flowCookie: string | undefined,
): Promise<SsoIdentity> {
  const settings = ssoSettings();
  if (!settings) throw new SsoError("password-only");
  const flow = openFlow(flowCookie);
  if (!flow) throw new SsoError("expired");
  const state = Buffer.from(query.get("state") || "");
  const expectedState = Buffer.from(flow.state);
  if (
    state.length !== expectedState.length ||
    !timingSafeEqual(state, expectedState)
  )
    throw new SsoError("expired");
  const code = query.get("code");
  if (query.get("error") || !code) throw new SsoError("refused");

  const found = await provider(settings);
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri(),
    code_verifier: flow.verifier,
  });
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  if (found.secretInBody) {
    body.set("client_id", settings.clientId);
    body.set("client_secret", settings.clientSecret);
  } else {
    // RFC 6749 section 2.3.1: each part is form-encoded before joining.
    const encode = (value: string) =>
      encodeURIComponent(value).replace(/%20/g, "+");
    headers.authorization = `Basic ${Buffer.from(
      `${encode(settings.clientId)}:${encode(settings.clientSecret)}`,
    ).toString("base64")}`;
  }
  const response = await fetch(found.tokenEndpoint, {
    method: "POST",
    headers,
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok)
    throw new Error(
      `The identity provider's token endpoint returned ${response.status}.`,
    );
  const { id_token } = tokenResponse.parse(await response.json());

  const { payload } = await jwtVerify(id_token, found.keys, {
    issuer: found.issuer,
    audience: settings.clientId,
    maxTokenAge: "10 minutes",
  });
  // With more than one audience, the token must be issued to this server.
  if (Array.isArray(payload.aud) && payload.aud.length > 1)
    ensure(
      payload.azp === settings.clientId,
      "The ID token is for another app.",
      401,
    );
  ensure(
    payload.nonce === flow.nonce,
    "The ID token doesn't match this sign-in.",
    401,
  );
  const subject = payload.sub;
  ensure(
    typeof subject === "string" && subject.length > 0 && subject.length <= 255,
    "The ID token has no subject.",
    401,
  );
  const email = z
    .email()
    .max(320)
    .safeParse(
      typeof payload.email === "string"
        ? payload.email.trim().toLowerCase()
        : "",
    );
  if (!email.success || payload.email_verified !== true)
    throw new SsoError("unverified");
  return {
    issuer: settings.issuer,
    subject,
    email: email.data,
    returnPath: flow.returnPath,
  };
}
