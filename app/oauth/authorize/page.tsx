import { auth } from "@clerk/nextjs/server";
import "@cloudflare/kumo/styles/standalone";
import "../../../web/workspace.css";
import AuthProvider from "../../auth-provider";
import {
  appOrigin,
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
  const session = await auth();
  if (!session.userId)
    return session.redirectToSignIn({
      returnBackUrl: `${appOrigin()}/oauth/authorize?${params}`,
    });
  const owner = `clerk:${session.userId}`;
  const user = await requireActiveAccount(owner);
  const account =
    user?.emailAddresses.find(
      (email) => email.id === user.primaryEmailAddressId,
    )?.emailAddress ||
    user?.username ||
    session.userId;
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
