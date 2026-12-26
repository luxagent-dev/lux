import { clerkMiddleware } from "@clerk/nextjs/server";
import { NextResponse, type NextRequest } from "next/server";
import { authUrl, homeReturnPath } from "./app/auth-redirect.ts";
import { withoutPageTitle, workspaceRewrite } from "./src/page-address.ts";
import { identityKind } from "./src/identity.ts";

// Accept only session tokens issued to this site. Clerk skips the check when
// the list is empty, so a missing APP_ORIGIN names a site that cannot exist
// (.invalid is reserved) and every browser session is refused.
const authorizedParty = process.env.APP_ORIGIN || "https://app-origin.invalid";

const SIGNED_OUT_HOMEPAGE = "/signed-out";

// The internal route avoids competing with the public information pages.
async function workspacePage(
  request: NextRequest,
  signedIn?: () => Promise<boolean>,
) {
  const path = request.nextUrl.pathname;
  if (path.startsWith("/dashboard/"))
    return new NextResponse(null, { status: 404 });
  const destination = workspaceRewrite(path);
  if (!destination) return;
  const target = request.nextUrl.clone();
  // Next embeds the original URL in the page, even on a redirect or 404.
  // Start with the stable key and restore the title after the access check.
  const stable = withoutPageTitle(path);
  if (
    stable !== path &&
    (request.method === "GET" || request.method === "HEAD")
  ) {
    target.pathname = stable;
    if (signedIn && !(await signedIn()))
      return NextResponse.redirect(
        new URL(authUrl("/sign-in", stable + target.search), request.url),
      );
    return NextResponse.redirect(target);
  }
  target.pathname = destination;
  return NextResponse.rewrite(target);
}

// A server with its own accounts reads its session cookie in pages and
// routes, so the proxy only keeps the signed-out homepage address closed.
function localProxy(request: NextRequest) {
  if (request.nextUrl.pathname === SIGNED_OUT_HOMEPAGE)
    return NextResponse.redirect(new URL("/", request.url));
  return workspacePage(request);
}

const clerkProxy = clerkMiddleware(
  async (auth, request) => {
    const { pathname } = request.nextUrl;
    // The signed-out homepage only exists behind "/".
    if (pathname === SIGNED_OUT_HOMEPAGE)
      return NextResponse.redirect(new URL("/", request.url));
    // Signed-out visitors get the prerendered homepage, not a server render.
    // An invitation link goes to sign-in first, then back to the invitation.
    if (pathname === "/" && !(await auth()).userId) {
      if (request.nextUrl.searchParams.has("workspaceInvite"))
        return NextResponse.redirect(
          new URL(
            authUrl("/sign-in", homeReturnPath(request.nextUrl.search)),
            request.url,
          ),
        );
      return NextResponse.rewrite(new URL(SIGNED_OUT_HOMEPAGE, request.url));
    }
    return workspacePage(request, async () => !!(await auth()).userId);
  },
  {
    signInUrl: "/sign-in",
    signUpUrl: "/sign-up",
    authorizedParties: [authorizedParty],
    jwtKey: process.env.CLERK_JWT_KEY,
  },
);

export default identityKind() === "local" ? localProxy : clerkProxy;

// Workers and cron use their own scoped credentials, not browser sessions.
// Name each such route exactly: any other address reaches the catch-all route,
// which fails unless the proxy ran.
export const config = {
  matcher: [
    "/",
    "/signed-out",
    "/dashboard/:path*",
    "/api",
    "/admin(.*)",
    "/reviews(.*)",
    "/search",
    "/:workspace([a-z0-9][a-z0-9-]{1,39})",
    "/:workspace([a-z0-9][a-z0-9-]{1,39})/:section(agents|agent|findings|finding|project|run|runs|usage|reviews|review|settings|checks|check|invite|home|feed)/:path*",
    "/oauth/authorize",
    "/oauth/consent",
    "/approve/(.*)",
    "/sign-in(.*)",
    "/sign-up(.*)",
    "/finding-invite(.*)",
    "/__clerk(.*)",
    "/api/((?!v1(?:/|$)|worker/[^/]+$|check-picture/[^/]+/[^/]+/[^/]+$|(?:clerk-webhook|connector|cron|health|integrations/(?:github|linear)/webhook|integrations/slack/(?:actions|events)|release/(?:discord|migrate))$).*)",
  ],
};
