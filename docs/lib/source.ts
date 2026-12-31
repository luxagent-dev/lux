import { loader } from "fumadocs-core/source";
import { defineDocs } from "fumadocs-mdx/macro";
import { DOCS, SITE, SOURCE } from "./site.ts";
import { mdx } from "../components/mdx.tsx";

const docs = defineDocs({ dir: "content" });

export const source = loader(docs.toFumadocsSource(), { baseUrl: "/" });

export type DocsPage = NonNullable<ReturnType<typeof source.getPage>>;

/** The Markdown of a page, with the address of each heading after it. */
export async function pageText(slugs: string[]) {
  const page = source.getPage(slugs, { props: { components: mdx } });
  return page?.data.getText("processed");
}

/** A page as Markdown, for the copy button, its .md address and agents. */
export async function pageMarkdown(slugs: string[]) {
  const page = source.getPage(slugs);
  const text = await pageText(slugs);
  if (!page || text === undefined) return;
  return `# ${page.data.title}\n\n${page.data.description}\n\n${text
    .replace(/^(#{2,} .*?) \[#[\w-]+\]$/gm, "$1")
    // The title and the marked lines of code are only for the page.
    .replace(/^( *```\w+) .*$/gm, "$1")
    .replace(/\]\(\/(?!\/)/g, `](${DOCS}/`)
    .trim()}\n`;
}

export const markdownAddress = (url: string) =>
  url === "/" ? "/index.md" : `${url}.md`;

export function llmsText() {
  const pages = source
    .getPages()
    .map(
      ({ url, data }) =>
        `- [${data.title}](${DOCS}${markdownAddress(url)}): ${data.description}`,
    );
  return `# Lux documentation

> Lux reads a GitHub repository, finds bugs in the code, and shows the lines that are wrong and how to fix them.

${pages.join("\n")}

## Elsewhere

- [What Lux is for, what it costs and how to connect](${SITE}/llms.txt)
- [Source on GitHub](${SOURCE})
`;
}
