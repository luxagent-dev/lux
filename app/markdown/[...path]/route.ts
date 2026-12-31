import {
  blogMarkdown,
  guidesMarkdown,
  homeMarkdown,
  informationMarkdown,
} from "../../public-markdown.ts";
import {
  contentPages,
  markdownPages,
  type ContentPath,
} from "../../content-pages.ts";
import { readPosts } from "../../blog.ts";
import { readMarkdown, type PostPath } from "../../content.ts";

// next.config.ts maps the public .md addresses here.
export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return [
    ...markdownPages,
    ...readPosts().map(({ slug }) => `blog/${slug}`),
  ].map((path) => ({ path: path.split("/") }));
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
        : path === "blog"
          ? blogMarkdown()
          : path.startsWith("blog/") || Object.hasOwn(contentPages, path)
            ? readMarkdown(path as ContentPath | PostPath)
            : informationMarkdown(path);
  return new Response(text, {
    headers: { "content-type": "text/markdown; charset=utf-8" },
  });
}
