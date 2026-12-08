import "@cloudflare/kumo/styles/standalone";
import "../../../web/workspace.css";
import AuthProvider from "../../auth-provider";
import { requireIdentity } from "../../identity";
import {
  authorizationRequest,
  consentTicket,
  OAUTH_CONNECTION_DAYS,
} from "../../../src/agent-oauth";
import { requireActiveAccount } from "../../../src/customer-account";
import { csrf } from "../../../src/hosted-api";
import { OAuthConsent } from "../../../web/agent-connection";
import { hostedCreditsEnabled } from "../../../src/prepaid";
export const dynamic = "force-dynamic";
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    for (const item of Array.isArray(value)
      ? value
      : value === undefined
        ? []
        : [value])
      params.append(key, item);
  }
  let authorization;
  try {
    authorization = authorizationRequest(params);
  } catch {
    return (
      <main className="connection-page">
        <h1>Cannot connect this application</h1>
        <p>
          The connection request is invalid or expired. Start again from your
          agent application.
        </p>
        <a href="/">Return to Lux</a>
      </main>
    );
  }
  const { owner } = await requireIdentity(`/oauth/authorize?${params}`);
  const { label: account } = await requireActiveAccount(owner);
  return (
    <AuthProvider>
      <OAuthConsent
        prepaid={hostedCreditsEnabled()}
        account={account}
        expiresInDays={OAUTH_CONNECTION_DAYS}
        name={authorization.name}
        callback={new URL(authorization.redirect).origin}
        ticket={consentTicket(owner, authorization)}
        csrf={csrf(owner)}
        scopes={authorization.scopes}
      />
    </AuthProvider>
  );
}
