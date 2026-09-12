import type { NextConfig } from "next";
const config: NextConfig = {
  // Missing keys must not provision an unclaimed Clerk application.
  env: { NEXT_PUBLIC_CLERK_KEYLESS_DISABLED: "true" },
  serverExternalPackages: ["playwright", "pg"],
  outputFileTracingIncludes: { "/": ["./web/index.html"] },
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
    ];
  },
};
export default config;
