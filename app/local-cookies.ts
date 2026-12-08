import type { LocalSession } from "../src/local-accounts.ts";

// Cookies for a server that keeps its own accounts. They are secure whenever
// the server is served over https.
export const secureCookies = () =>
  (process.env.APP_ORIGIN || "").startsWith("https://");

export const sessionCookie = (session: LocalSession) => ({
  httpOnly: true,
  sameSite: "lax" as const,
  secure: secureCookies(),
  path: "/",
  maxAge: session.maxAge,
});
