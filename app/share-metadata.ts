import { markdownPages } from "./content-pages.ts";
import type { Metadata } from "next";

/** The picture in link previews of the homepage and every other public page. */
export const sharePicture = {
  url: "/landing/opengraph-image.jpg",
  width: 1200,
  height: 630,
  alt: "Lux is an autonomous software engineer that finds and fixes bugs in your codebase.",
};

/** What search results and link previews show for a public page at `path`. */
export function shareMetadata(
  path: string,
  title: string,
  description: string,
) {
  return {
    title: `${title} · Lux`,
    description,
    alternates: {
      canonical: `/${path}`,
      types: markdownPages.includes(path)
        ? { "text/markdown": `/${path}.md` }
        : undefined,
    },
    openGraph: {
      type: "website",
      siteName: "Lux",
      title,
      description,
      url: `/${path}`,
      images: [sharePicture],
    },
    twitter: { card: "summary_large_image", images: [sharePicture] },
  } satisfies Metadata;
}
