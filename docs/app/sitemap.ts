import type { MetadataRoute } from "next";
import { DOCS } from "../lib/site.ts";
import { source } from "../lib/source.ts";

export default function sitemap(): MetadataRoute.Sitemap {
  return source.getPages().map(({ url }) => ({ url: new URL(url, DOCS).href }));
}
