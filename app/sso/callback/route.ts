import { NextResponse, type NextRequest } from "next/server";
import { UserError } from "../../../src/domain.ts";
import { identityKind } from "../../../src/identity.ts";
import { log } from "../../../src/operational-logs.ts";
import { authUrl } from "../../auth-redirect.ts";
import { sessionCookie } from "../../local-cookies.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Where the identity provider sends the browser back. A verified person gets
// a session and goes where they were headed; anyone else returns to sign-in
// with the reason.
export async function GET(request: NextRequest) {
  if (identityKind() !== "local") return new Response(null, { status: 404 });
  const origin = process.env.APP_ORIGIN!;
  const sso = await import("../../../src/local-sso.ts");
  const { SESSION_COOKIE, signInWithSso } =
    await import("../../../src/local-accounts.ts");
  const flow = request.cookies.get(sso.SSO_FLOW_COOKIE)?.value;
  let response: NextResponse;
  try {
    const identity = await sso.finishSso(request.nextUrl.searchParams, flow);
    const session = await signInWithSso(identity);
    response = NextResponse.redirect(new URL(identity.returnPath, origin), 303);
    response.cookies.set(SESSION_COOKIE, session.value, sessionCookie(session));
  } catch (error) {
    const reason = error instanceof sso.SsoError ? error.reason : "failed";
    if (error instanceof UserError) log.warn("Single sign-on refused.", error);
    else log.error("Single sign-on failed.", error);
    response = NextResponse.redirect(
      new URL(
        `${authUrl("/sign-in", sso.ssoReturnPath(flow))}&sso_error=${reason}`,
        origin,
      ),
      303,
    );
  }
  response.cookies.delete({
    name: sso.SSO_FLOW_COOKIE,
    path: sso.SSO_CALLBACK_PATH,
  });
  response.headers.set("Cache-Control", "no-store");
  return response;
}
