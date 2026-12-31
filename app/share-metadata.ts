import { markdownPages } from "./content-pages.ts";
import type { Metadata } from "next";

/** The picture in link previews of the homepage and every other public page. */
export const sharePicture = {
  url: "/landing/opengraph-image.jpg",
  width: 1200,
  height: 630,
  alt: "Lux is an autonomous agent that finds and fixes bugs in your codebase.",
};

/** Whether agents can read the page as text, at its address plus ".md". */
const hasMarkdown = (path: string) =>
  markdownPages.includes(path) || /^blog\/[^/]+$/.test(path);

/** What search results and link previews show for a public page at `path`. */
export function shareMetadata(
  path: string,
  title: string,
  description: string,
  picture = sharePicture,
) {
  return {
    title: `${title} · Lux`,
    description,
    alternates: {
      canonical: `/${path}`,
      types: hasMarkdown(path) ? { "text/markdown": `/${path}.md` } : undefined,
    },
    openGraph: {
      type: "website",
      siteName: "Lux",
      title,
      description,
      url: `/${path}`,
      images: [picture],
    },
    twitter: { card: "summary_large_image", images: [picture] },
  } satisfies Metadata;
}
