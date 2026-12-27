import { clerkMiddleware } from "@clerk/nextjs/server";
import { NextResponse, type NextRequest } from "next/server";
import { authUrl, homeReturnPath } from "./app/auth-redirect.ts";
import { identityKind } from "./src/identity.ts";

// Accept only session tokens issued to this site. Clerk skips the check when
// the list is empty, so a missing APP_ORIGIN names a site that cannot exist
// (.invalid is reserved) and every browser session is refused.
const authorizedParty = process.env.APP_ORIGIN || "https://app-origin.invalid";

const SIGNED_OUT_HOMEPAGE = "/signed-out";

// A server with its own accounts reads its session cookie in pages and
// routes, so the proxy only keeps the signed-out homepage address closed.
function localProxy(request: NextRequest) {
  if (request.nextUrl.pathname === SIGNED_OUT_HOMEPAGE)
    return NextResponse.redirect(new URL("/", request.url));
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
      const { searchParams } = request.nextUrl;
      const queue = searchParams.getAll("findingInvite");
      if (
        searchParams.has("workspaceInvite") ||
        (queue.length === 1 && /^[A-Za-z0-9_-]{43}$/.test(queue[0] ?? ""))
      )
        return NextResponse.redirect(
          new URL(
            authUrl("/sign-in", homeReturnPath(request.nextUrl.search)),
            request.url,
          ),
        );
      return NextResponse.rewrite(new URL(SIGNED_OUT_HOMEPAGE, request.url));
    }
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
    "/api",
    "/admin(.*)",
    "/reviews(.*)",
    "/search",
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
