import type { MetadataRoute } from "next";
import { contentPages } from "./content-pages";
import { publicPages } from "./public-links";
import { siteOrigin } from "./site-origin";

// No lastModified: a made-up date is worse than none.
export default function sitemap(): MetadataRoute.Sitemap {
  return [
    "",
    "guides",
    ...Object.keys(contentPages),
    ...Object.keys(publicPages),
  ].map((path) => ({
    url: `${siteOrigin}/${path}`,
  }));
}
