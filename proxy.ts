import { clerkMiddleware } from "@clerk/nextjs/server";
import {
  NextResponse,
  type NextFetchEvent,
  type NextRequest,
} from "next/server";
import { authUrl, homeReturnPath } from "./app/auth-redirect.ts";
import {
  listQuery,
  pageAddress,
  withoutPageTitle,
  workspaceRewrite,
} from "./src/page-address.ts";
import { identityKind } from "./src/identity.ts";

// Accept only session tokens issued to this site. Clerk skips the check when
// the list is empty, so a missing APP_ORIGIN names a site that cannot exist
// (.invalid is reserved) and every browser session is refused.
const authorizedParty = process.env.APP_ORIGIN || "https://app-origin.invalid";

const SIGNED_OUT_HOMEPAGE = "/signed-out";

// The internal route avoids competing with the public information pages.
function workspacePage(request: NextRequest) {
  const destination = workspaceRewrite(request.nextUrl.pathname);
  if (!destination) return;
  const target = request.nextUrl.clone();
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
    return workspacePage(request);
  },
  {
    signInUrl: "/sign-in",
    signUpUrl: "/sign-up",
    authorizedParties: [authorizedParty],
    jwtKey: process.env.CLERK_JWT_KEY,
  },
);

const handle = identityKind() === "local" ? localProxy : clerkProxy;

export default function proxy(request: NextRequest, event: NextFetchEvent) {
  const path = request.nextUrl.pathname;
  if (path.startsWith("/dashboard/"))
    return new NextResponse(null, { status: 404 });
  // Keep the original authenticated routes. A public page caught only by
  // the workspace matcher must retain its normal cache and sign-in behavior.
  if (
    path === "/search" ||
    (path !== "/" &&
      !/^\/(?:api|admin|reviews|search|signed-out|sign-in|sign-up|finding-invite|approve|__clerk|oauth)(?:\/|$)/.test(
        path,
      ))
  ) {
    if (path !== "/search" && !workspaceRewrite(path))
      return NextResponse.next();
    // A session refresh can redirect before the authentication callback runs.
    const address = path + request.nextUrl.search;
    let stable = withoutPageTitle(address);
    const query = new URL(stable, request.url).searchParams;
    const route = path === "/search" ? "search" : pageAddress(path)?.route;
    if ((route === "findings" || route === "project") && query.has("search"))
      stable = stable.split("?")[0] + listQuery(query);
    if (route === "search" && query.has("q")) {
      const words = query.get("q")!;
      query.delete("q");
      stable =
        path +
        (query.size ? "?" + query : "") +
        "#search?" +
        new URLSearchParams({ q: words });
    }
    if (stable !== address) {
      const target = new URL(stable, request.url);
      const response = NextResponse.redirect(target);
      response.headers.set("Referrer-Policy", "no-referrer");
      return response;
    }
  }
  return handle(request, event);
}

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
    "/:workspace([a-z0-9][a-z0-9-]{1,39})/:section(agents|agent|findings|finding|project|run|runs|usage|reviews|review|settings|checks|check|invite|home|feed|search)/:path*",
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
