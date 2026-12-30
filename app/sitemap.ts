import type { MetadataRoute } from "next";
import { readPosts, readTopics } from "./blog";
import { contentPages } from "./content-pages";
import { publicPages } from "./public-links";
import { siteOrigin } from "./site-origin";

// No lastModified: a made-up date is worse than none.
export default function sitemap(): MetadataRoute.Sitemap {
  const posts = readPosts();
  return [
    "",
    "guides",
    "blog",
    ...posts.map(({ slug }) => `blog/${slug}`),
    ...readTopics(posts)
      .filter(({ ofAll }) => !ofAll)
      .map(({ slug }) => `blog/topic/${slug}`),
    ...Object.keys(contentPages),
    ...Object.keys(publicPages),
  ].map((path) => ({
    url: `${siteOrigin}/${path}`,
  }));
}
