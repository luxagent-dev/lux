import type { NextConfig } from "next";
import { markdownPages } from "./app/content-pages.ts";
const config: NextConfig = {
  agentRules: false,
  experimental: {
    agentUpgrade: false,
    inlineCss: true,
    // A server image is built once, so its compiler cache would only be thrown away.
    turbopackFileSystemCacheForBuild: process.env.LUX_BUILD_CACHE !== "off",
  },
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
    LUX_BUILD_SOURCE_LINES: process.env.LUX_BUILD_SOURCE_LINES || "",
  },
  serverExternalPackages: ["playwright", "pg", "discord.js"],
  async redirects() {
    // The first blog post replaced these. A link to one bug keeps its #id.
    const posts = ["/results", "/bugs", "/accuracy"].flatMap((source) =>
      ["", ".md"].map((type) => ({
        source: source + type,
        destination: `/blog/bugs-lux-found${type}`,
        permanent: true,
      })),
    );
    // Prices are on the homepage.
    const prices = ["/pricing", "/pricing.md"].map((source) => ({
      source,
      destination: "/#pricing",
      permanent: true,
    }));
    return [...posts, ...prices];
  },
  async rewrites() {
    return [
      // Crawlers and feed readers ask for this address without reading the page.
      { source: "/favicon.ico", destination: "/brand/lux-icon.png" },
      // Agents can read the public pages as Markdown.
      ...markdownPages.map((path) => ({
        source: `/${path}.md`,
        destination: `/markdown/${path}`,
      })),
      {
        source: "/blog/:post([a-z0-9-]+).md",
        destination: "/markdown/blog/:post",
      },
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
      // The browser asks for the site icon again each time the address changes,
      // twice for every finding someone opens. It may reuse its copy for a day.
      ...["/brand/lux-icon.png", "/logo.png", "/landing/logo.png"].map(
        (source) => ({
          source,
          headers: [{ key: "Cache-Control", value: "public, max-age=86400" }],
        }),
      ),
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
