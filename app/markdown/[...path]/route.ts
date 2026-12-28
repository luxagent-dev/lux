import {
  guidesMarkdown,
  homeMarkdown,
  informationMarkdown,
} from "../../public-markdown.ts";
import {
  contentPages,
  markdownPages,
  type ContentPath,
} from "../../content-pages.ts";
import { readMarkdown } from "../../content.ts";

// next.config.ts maps the public .md addresses here.
export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return markdownPages.map((path) => ({ path: path.split("/") }));
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const path = (await params).path.join("/");
  const text =
    path === "home"
      ? homeMarkdown()
      : path === "guides"
        ? guidesMarkdown()
        : Object.hasOwn(contentPages, path)
          ? readMarkdown(path as ContentPath)
          : informationMarkdown(path);
  return new Response(text, {
    headers: { "content-type": "text/markdown; charset=utf-8" },
  });
}
