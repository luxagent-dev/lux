import type { NextConfig } from "next";
import {
  markdownAddress,
  markdownRoute,
  publicPaths,
} from "./app/markdown-paths.ts";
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
  // The results page replaced these two. A link to one bug keeps its #id.
  async redirects() {
    return ["/bugs", "/accuracy"].flatMap((source) =>
      ["", ".md"].map((type) => ({
        source: source + type,
        destination: `/results${type}`,
        permanent: true,
      })),
    );
  },
  async rewrites() {
    return [
      // Crawlers and feed readers ask for this address without reading the page.
      { source: "/favicon.ico", destination: "/brand/lux-icon.png" },
      // Agents can read each public page as Markdown.
      ...publicPaths.map((path) => ({
        source: markdownAddress(path),
        destination: markdownRoute(path)!,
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
      // A public page answers in HTML or Markdown at one address. Next.js
      // replaces the Vary header of a page it built ahead, so its HTML can't
      // tell a cache that. Instead, every cache must ask again before it uses a
      // copy, and the two never confirm each other. Vercel already sends this.
      ...(process.env.VERCEL ? [] : publicPaths).map((source) => ({
        source,
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=0, must-revalidate",
          },
        ],
      })),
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
