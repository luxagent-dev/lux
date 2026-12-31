import { about, readPosts } from "../../../blog.ts";
import { siteOrigin } from "../../../site-origin.ts";

export const dynamic = "force-static";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;" };
const escape = (text: string) =>
  text.replace(/[&<]/g, (mark) => ESCAPES[mark]!);

export function GET() {
  const items = readPosts().map(
    ({ slug, title, description, author, date }) => {
      const address = `${siteOrigin}/blog/${slug}`;
      return `<item>
<title>${escape(title)}</title>
<link>${address}</link>
<guid>${address}</guid>
<pubDate>${new Date(date).toUTCString()}</pubDate>
<dc:creator>${escape(author)}</dc:creator>
<description>${escape(description)}</description>
</item>`;
    },
  );
  const feed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel>
<title>Lux blog</title>
<link>${siteOrigin}/blog</link>
<description>${about}</description>
<language>en</language>
<atom:link href="${siteOrigin}/blog/rss.xml" rel="self" type="application/rss+xml"/>
${items.join("\n")}
</channel>
</rss>
`;
  return new Response(feed, {
    headers: { "content-type": "application/rss+xml; charset=utf-8" },
  });
}
