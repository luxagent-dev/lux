import { generatedPages } from "../../markdown-paths.ts";
import { markdownHeaders, pageMarkdown } from "../../page-markdown.ts";

// The Markdown behind the homepage and the information pages. next.config.ts
// points each address plus ".md" here.
export const dynamicParams = false;
// Model rates can change on a set date; rebuild as often as the pricing page.
export const revalidate = 86400;

export function generateStaticParams() {
  return generatedPages.map((page) => ({ page }));
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ page: string }> },
) {
  const { page } = await params;
  return new Response(pageMarkdown(page), {
    headers: markdownHeaders(page === "home" ? "/" : `/${page}`),
  });
}
