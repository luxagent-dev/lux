import { auth } from "@clerk/nextjs/server";
import "@cloudflare/kumo/styles/standalone";
import AuthProvider from "../../auth-provider";
import {
  appOrigin,
  authorizationRequest,
  consentTicket,
} from "../../../src/agent-oauth";
import { permissionLabels } from "../../../src/customer-permissions";
import { requireActiveAccount } from "../../../src/customer-account";
import { csrf } from "../../../src/hosted-api";
import { OAuthConsent } from "../../../web/agent-connection";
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
  await requireActiveAccount(owner);
  return (
    <AuthProvider>
      <OAuthConsent
        prepaid={process.env.LUX_BILLING_MODE === "prepaid"}
        name={authorization.name}
        callback={new URL(authorization.redirect).origin}
        ticket={consentTicket(owner, authorization)}
        csrf={csrf(owner)}
        permissions={authorization.scopes.map(
          (scope) => permissionLabels[scope as keyof typeof permissionLabels],
        )}
      />
    </AuthProvider>
  );
}
