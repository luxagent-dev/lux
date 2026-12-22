import {
  exchangeToken,
  registerClient,
  revokeOAuth,
  oauthResponse,
  oauthFailure,
  OAuthError,
} from "../../../src/agent-oauth";
import { oauthForm } from "../../../src/oauth-http";
import { jsonBody, requestDiagnostics } from "../../../src/hosted-api";
import { requireActiveAccount } from "../../../src/customer-account";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
async function execute(request: Request) {
  try {
    if (request.headers.has("authorization"))
      throw new OAuthError(
        "invalid_client",
        "Use a public client without a client secret.",
      );
    const path = new URL(request.url).pathname;
    if (path === "/oauth/register")
      return oauthResponse(registerClient(await jsonBody(request, 12000)), 201);
    if (path === "/oauth/token")
      return oauthResponse(
        await exchangeToken(await oauthForm(request), requireActiveAccount),
      );
    if (path === "/oauth/revoke") {
      await revokeOAuth(await oauthForm(request));
      return new Response(null, {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
        },
      });
    }
    return new Response(null, { status: 404 });
  } catch (error) {
    return oauthFailure(error);
  }
}
export function POST(request: Request) {
  return requestDiagnostics(request, () => execute(request));
}
export function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "600",
    },
  });
}
