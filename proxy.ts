import { clerkMiddleware } from "@clerk/nextjs/server";

// Accept only session tokens issued to this site. Clerk skips the check when
// the list is empty, so a missing APP_ORIGIN names a site that cannot exist
// (.invalid is reserved) and every browser session is refused.
const authorizedParty = process.env.APP_ORIGIN || "https://app-origin.invalid";

export default clerkMiddleware({
  signInUrl: "/sign-in",
  signUpUrl: "/sign-up",
  authorizedParties: [authorizedParty],
  jwtKey: process.env.CLERK_JWT_KEY,
});

// Workers and cron use their own scoped credentials, not browser sessions.
export const config = {
  matcher: [
    "/",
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
    "/api/((?!worker(?:/|$)|connector(?:/|$)|cron(?:/|$)|health(?:/|$)|release/migrate(?:/|$)|v1(?:/|$)|clerk-webhook(?:/|$)|integrations/github/webhook(?:/|$)|integrations/(?:slack/(?:actions|events)|discord/(?:actions|runs|logs))(?:/|$)).*)",
  ],
};
