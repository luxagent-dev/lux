import { clerkMiddleware } from "@clerk/nextjs/server";
import {
  NextResponse,
  type NextFetchEvent,
  type NextRequest,
} from "next/server";
import { authUrl } from "./app/auth-redirect.ts";
import { markdownRoute, prefersMarkdown } from "./app/markdown-paths.ts";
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
      if (request.nextUrl.searchParams.has("workspaceInvite"))
        return NextResponse.redirect(
          new URL(
            authUrl("/sign-in", `/${request.nextUrl.search}`),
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

const local = identityKind() === "local";

// A request that prefers Markdown gets the page's Markdown version at the same
// address. Only its Accept header decides, never who seems to be asking. The
// two versions are separate files, so no cache here can swap them.
function markdownPage(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const route = markdownRoute(pathname);
  if (
    !route ||
    !["GET", "HEAD"].includes(request.method) ||
    !prefersMarkdown(request.headers.get("accept")) ||
    // A server with its own accounts has no public homepage.
    (local && pathname === "/")
  )
    return undefined;
  return NextResponse.rewrite(new URL(route, request.url));
}

export default function proxy(request: NextRequest, event: NextFetchEvent) {
  return (
    markdownPage(request) ??
    (local ? localProxy(request) : clerkProxy(request, event))
  );
}

// Workers and cron use their own scoped credentials, not browser sessions.
// Name each such route exactly: any other address reaches the catch-all route,
// which fails unless the proxy ran.
export const config = {
  matcher: [
    "/",
    // Public pages come here only when a request mentions Markdown. Next.js
    // needs this list written out; a test compares it with the pages.
    {
      source:
        "/(home|bugs|accuracy|pricing|privacy|terms|support|guides/[^/.]+)",
      has: [{ type: "header", key: "accept", value: ".*text/markdown.*" }],
    },
    "/signed-out",
    "/api",
    "/admin(.*)",
    "/reviews(.*)",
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
