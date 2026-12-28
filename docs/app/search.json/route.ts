import { createSearchAPI } from "fumadocs-core/search/server";
import { mdx } from "../../components/mdx.tsx";
import { source } from "../../lib/source.ts";

type Parts = Awaited<
  ReturnType<
    NonNullable<ReturnType<typeof source.getPage>>["data"]["structuredData"]
  >
>;

/** One result for each line, so a table row or an API field stands alone. */
const byLine = (parts: Parts): Parts => ({
  ...parts,
  contents: parts.contents.flatMap(({ heading, content }) =>
    content
      .split("\n")
      .map((line) =>
        /^\s*\|/.test(line)
          ? line
              .split("|")
              .map((cell) => cell.trim())
              .filter((cell) => cell && !/^:?-+:?$/.test(cell))
              .join(": ")
          : line.replace(/^\s*(?:[-*]|\d+\.)\s+/, "").trim(),
      )
      .filter(Boolean)
      .map((line) => ({ heading, content: line })),
  ),
});

// The index is a file. The browser downloads it when someone starts to search.
export const dynamic = "force-static";
export const { staticGET: GET } = createSearchAPI("advanced", {
  indexes: () =>
    Promise.all(
      source.getPages().map(async ({ slugs, url, data }) => {
        const page = source.getPage(slugs, { props: { components: mdx } })!;
        return {
          id: url,
          url,
          title: data.title,
          description: data.description,
          structuredData: byLine(await page.data.structuredData()),
        };
      }),
    ),
});
