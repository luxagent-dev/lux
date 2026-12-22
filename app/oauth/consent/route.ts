import { currentIdentity } from "../../identity";
import { timingSafeEqual } from "node:crypto";
import {
  appOrigin,
  approveConnection,
  readConsent,
  authorizationRedirect,
  oauthFailure,
  OAuthError,
} from "../../../src/agent-oauth";
import { oauthForm } from "../../../src/oauth-http";
import { requireActiveAccount } from "../../../src/customer-account";
import { PostgresStore } from "../../../src/postgres";
import { csrf, requestDiagnostics } from "../../../src/hosted-api";
export const runtime = "nodejs";
async function execute(request: Request) {
  try {
    const identity = await currentIdentity();
    if (!identity || request.headers.get("origin") !== appOrigin())
      throw new OAuthError(
        "access_denied",
        "Sign in to Lux and open the connection request again.",
        403,
      );
    const { owner } = identity;
    const form = await oauthForm(request);
    const supplied = Buffer.from(form.csrf || "");
    const expected = Buffer.from(csrf(owner));
    if (
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    )
      throw new OAuthError(
        "access_denied",
        "Open the connection request again.",
        403,
      );
    await requireActiveAccount(owner);
    const authorization = readConsent(form.ticket || "", owner);
    if (!["allow", "deny"].includes(form.decision || ""))
      throw new OAuthError("invalid_request", "Choose Connect or Cancel.");
    const location =
      form.decision === "allow"
        ? await approveConnection(new PostgresStore(owner), form.ticket!)
        : authorizationRedirect(authorization, { error: "access_denied" });
    return new Response(null, {
      status: 303,
      headers: {
        Location: location,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  } catch (error) {
    return oauthFailure(error);
  }
}

export function POST(request: Request) {
  return requestDiagnostics(request, () => execute(request));
}
