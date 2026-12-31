import type { MetadataRoute } from "next";
import { DOCS } from "../lib/site.ts";

// Search engines see the real site only, never a preview of it.
export default function robots(): MetadataRoute.Robots {
  return process.env.VERCEL_ENV === "production"
    ? { rules: { userAgent: "*", allow: "/" }, sitemap: `${DOCS}/sitemap.xml` }
    : { rules: { userAgent: "*", disallow: "/" } };
}
