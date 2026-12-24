import type { NextConfig } from "next";
import { contentPages } from "./app/content-pages.ts";
const config: NextConfig = {
  agentRules: false,
  experimental: { agentUpgrade: false, inlineCss: true },
  deploymentId: process.env.LUX_DEPLOYMENT_ID,
  typescript: { tsconfigPath: "tsconfig.production.json" },
  outputFileTracingIncludes: {
    "/*": ["./dist/native-browser.cjs"],
    "/api/release/migrate": ["./migrations/*.sql"],
    // The homepage demo's static copy, read when the homepage renders.
    "/": ["./app/demo/demo-snapshot.html"],
  },
  outputFileTracingExcludes: { "/*": ["./.env*", "./test-results/**"] },
  // Missing keys must not provision an unclaimed Clerk application.
  env: {
    NEXT_PUBLIC_CLERK_KEYLESS_DISABLED: "true",
    LUX_BUILD_SOURCE_SHA:
      process.env.LUX_BUILD_SOURCE_SHA ||
      process.env.VERCEL_GIT_COMMIT_SHA ||
      "",
  },
  serverExternalPackages: ["playwright", "pg", "discord.js"],
  // Agents can read each evidence page and guide as Markdown.
  async rewrites() {
    return Object.keys(contentPages).map((path) => ({
      source: `/${path}.md`,
      destination: `/markdown/${path}`,
    }));
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Frame-Options", value: "DENY" },
          {
            key: "Content-Security-Policy",
            value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
          },
        ],
      },
      {
        // The homepage shows the demo workspace in a frame from this site.
        source: "/demo",
        headers: [
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          {
            key: "Content-Security-Policy",
            value: "frame-ancestors 'self'; object-src 'none'; base-uri 'self'",
          },
        ],
      },
      {
        source: "/design/preview",
        headers: [
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          {
            key: "Content-Security-Policy",
            value: "frame-ancestors 'self'; object-src 'none'; base-uri 'self'",
          },
        ],
      },
      {
        source: "/oauth/authorize",
        // Native form posts need their same-origin Origin header. The consent
        // response still uses no-referrer when redirecting to the client.
        headers: [{ key: "Referrer-Policy", value: "same-origin" }],
      },
      {
        // The approval form posts back to Lux and needs its Origin header.
        source: "/approve/:id",
        headers: [{ key: "Referrer-Policy", value: "same-origin" }],
      },
    ];
  },
};
export default config;
