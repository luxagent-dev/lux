import { pageMarkdown, source } from "../../../lib/source.ts";

// next.config.ts maps the public .md addresses here.
export const dynamic = "force-static";
export const dynamicParams = false;

export const generateStaticParams = () =>
  source.getPages().map(({ slugs }) => ({ path: slugs }));

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ path?: string[] }> },
) {
  const text = await pageMarkdown((await params).path ?? []);
  return new Response(text ?? "Not found", {
    status: text ? 200 : 404,
    headers: { "content-type": "text/markdown; charset=utf-8" },
  });
}
