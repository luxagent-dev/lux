import { clerkMiddleware } from "@clerk/nextjs/server";

export default clerkMiddleware({
  signInUrl: "/sign-in",
  signUpUrl: "/sign-up",
  authorizedParties: process.env.APP_ORIGIN ? [process.env.APP_ORIGIN] : [],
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
    "/api/((?!worker(?:/|$)|cron(?:/|$)|health(?:/|$)|release/migrate(?:/|$)|v1(?:/|$)|clerk-webhook(?:/|$)|integrations/github/webhook(?:/|$)|integrations/(?:slack/(?:actions|events)|discord/(?:actions|runs|logs))(?:/|$)).*)",
  ],
};
