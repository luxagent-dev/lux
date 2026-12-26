import type { NextConfig } from "next";
import { contentPages } from "./app/content-pages.ts";
const config: NextConfig = {
  agentRules: false,
  experimental: { agentUpgrade: false, inlineCss: true },
  // Only the homepage uses Tailwind. Every other stylesheet skips it.
  turbopack: {
    rules: {
      "**/homepage/landing.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  deploymentId: process.env.LUX_DEPLOYMENT_ID,
  // `bun run build` checks the same files, and the route types this build
  // writes, right after it. Next's own checker needs over 1 GB of memory, and
  // took minutes on the CI machine when memory was short.
  typescript: {
    tsconfigPath: "tsconfig.production.json",
    ignoreBuildErrors: true,
  },
  outputFileTracingIncludes: {
    "/*": ["./dist/native-browser.cjs"],
    "/api/release/migrate": ["./migrations/*.sql"],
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
  async redirects() {
    return [
      { source: "/home", destination: "/", permanent: true },
      // The results page replaced these two. A link to one bug keeps its #id.
      ...["/bugs", "/accuracy"].flatMap((source) =>
        ["", ".md"].map((type) => ({
          source: source + type,
          destination: `/results${type}`,
          permanent: true,
        })),
      ),
    ];
  },
  async rewrites() {
    return [
      // Crawlers and feed readers ask for this address without reading the page.
      { source: "/favicon.ico", destination: "/brand/lux-icon.png" },
      // Agents can read each evidence page and guide as Markdown.
      ...Object.keys(contentPages).map((path) => ({
        source: `/${path}.md`,
        destination: `/markdown/${path}`,
      })),
    ];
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
      // Self-hosted account forms post natively until their scripts load, and
      // Next refuses them without this site's Origin. Their addresses can hold
      // an invitation or reset token, and still never reach another site.
      ...["/sign-in", "/sign-up", "/reset-password", "/account/password"].map(
        (source) => ({
          source,
          headers: [{ key: "Referrer-Policy", value: "same-origin" }],
        }),
      ),
    ];
  },
};
export default config;
