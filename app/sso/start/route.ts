import { NextResponse, type NextRequest } from "next/server";
import { identityKind } from "../../../src/identity.ts";
import { log } from "../../../src/operational-logs.ts";
import { authUrl, safeAuthRedirect } from "../../auth-redirect.ts";
import { secureCookies } from "../../local-cookies.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Sends the browser to the identity provider to sign in, then back to
// redirect_url.
export async function GET(request: NextRequest) {
  if (identityKind() !== "local") return new Response(null, { status: 404 });
  const origin = process.env.APP_ORIGIN!;
  const returnPath = safeAuthRedirect(
    request.nextUrl.searchParams.get("redirect_url") ?? undefined,
  );
  const { SSO_CALLBACK_PATH, SSO_FLOW_COOKIE, startSso } =
    await import("../../../src/local-sso.ts");
  try {
    const start = await startSso(returnPath);
    const response = NextResponse.redirect(start.url, 303);
    response.cookies.set(SSO_FLOW_COOKIE, start.cookie.value, {
      httpOnly: true,
      sameSite: "lax",
      secure: secureCookies(),
      path: SSO_CALLBACK_PATH,
      maxAge: start.cookie.maxAge,
    });
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    log.error("Single sign-on could not start.", error);
    return NextResponse.redirect(
      new URL(`${authUrl("/sign-in", returnPath)}&sso_error=failed`, origin),
      303,
    );
  }
}
