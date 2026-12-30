import type { NextConfig } from "next";
import { createMDX } from "fumadocs-mdx/next";

const config: NextConfig = {
  poweredByHeader: false,
  agentRules: false,
  experimental: { agentUpgrade: false, inlineCss: true },
  // The docs are their own app. Nothing here reads the one in the folder above.
  outputFileTracingRoot: import.meta.dirname,
  turbopack: {
    root: import.meta.dirname,
    rules: {
      "**/app/docs.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async redirects() {
    return [
      ["/slack-and-discord", "/slack"],
      ["/linear-and-jira", "/linear"],
      ["/webhooks-and-email", "/webhooks"],
    ].flatMap(([source, destination]) =>
      ["", ".md"].map((suffix) => ({
        source: source + suffix,
        destination: destination + suffix,
        permanent: true,
      })),
    );
  },
  async rewrites() {
    return [
      { source: "/favicon.ico", destination: "/icon.png" },
      // Every page is also Markdown at its address plus ".md".
      { source: "/index.md", destination: "/markdown" },
      { source: "/:path*.md", destination: "/markdown/:path*" },
    ];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
    ];
  },
};

export default createMDX()(config);
