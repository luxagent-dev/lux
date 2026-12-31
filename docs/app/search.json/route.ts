import type { IndexedPage } from "../../lib/search.ts";
import { API_GROUP, placeOf } from "../../lib/navigation.ts";
import { pageText, source } from "../../lib/source.ts";

/** The words of Markdown, without its marks, its code and its pictures. */
const plain = (text: string) =>
  text
    .replace(/^ *```[^]*?^ *```$/gm, " ")
    .replace(/\(Picture: .*\)/g, " ")
    .replace(/^Token permission: .*$/gm, " ")
    .replace(/^\s*\|[\s|:-]+$/gm, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:[-*]|\d+\.)\s+/gm, "")
    .replace(/\s*\|\s*/g, " ")
    .replace(/[`*\\]/g, "")
    .replace(/\s+/g, " ")
    .trim();

// The index is a file. The browser downloads it soon after the first page.
export const dynamic = "force-static";
export async function GET() {
  const pages: IndexedPage[] = await Promise.all(
    source.getPages().map(async ({ slugs, url, data }) => {
      const { title, group } = placeOf(url);
      // Each heading, its address, and the text up to the next one.
      const [intro = "", ...parts] = (await pageText(slugs))!.split(
        /^#{2,3} (.*?) \[#([\w-]+)\]$/m,
      );
      const sections = [{ id: "", title: "", words: plain(intro) }];
      for (let at = 0; at < parts.length; at += 3)
        sections.push({
          id: parts[at + 1]!,
          title: plain(parts[at]!),
          words: plain(parts[at + 2]!),
        });
      // A page of the API is "Runs API" and not "Runs", so its name says more.
      const api = group === API_GROUP;
      return {
        url,
        title: api ? data.title : title,
        ...(api || title === data.title ? {} : { also: data.title }),
        detail: data.description ?? "",
        group,
        headings: sections.slice(1).map(({ id, title: heading, words }) => {
          const operation = /^[A-Z]+ \/api\/v1\S*/.exec(words)?.[0];
          return {
            id,
            title: heading,
            ...(operation ? { detail: operation } : {}),
          };
        }),
        text: sections.map(({ id, words }) => ({ id, words })),
      };
    }),
  );
  return Response.json(pages);
}
