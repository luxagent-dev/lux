import type { MetadataRoute } from "next";
import { siteOrigin } from "./site-origin";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: [
        "/api/",
        "/mcp",
        "/admin",
        "/reviews",
        "/oauth/",
        "/finding-invite",
      ],
    },
    sitemap: `${siteOrigin}/sitemap.xml`,
  };
}
