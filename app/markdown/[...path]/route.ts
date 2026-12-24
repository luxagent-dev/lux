import { contentPages, type ContentPath } from "../../content-pages.ts";
import { readMarkdown } from "../../content.ts";

// The Markdown behind each evidence page and guide, at the page's address plus
// ".md". next.config.ts points those addresses here.
export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return Object.keys(contentPages).map((path) => ({ path: path.split("/") }));
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const path = (await params).path.join("/") as ContentPath;
  return new Response(readMarkdown(path), {
    headers: { "content-type": "text/markdown; charset=utf-8" },
  });
}
