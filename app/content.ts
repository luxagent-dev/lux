import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { guidePaths, type ContentPath } from "./content-pages.ts";
import { shareMetadata } from "./share-metadata.ts";

export type Section = { title: string; body: string };
export type ContentPage = {
  title: string;
  description: string;
  data: Record<string, unknown>;
  intro: string;
  sections: Section[];
};

export function readGuides() {
  return guidePaths.map((path) => {
    const { title, description, data } = readPage(path);
    return {
      href: `/${path}`,
      title,
      summary: typeof data.summary === "string" ? data.summary : description,
    };
  });
}

export function readMarkdown(path: ContentPath) {
  return readFileSync(join(process.cwd(), "content", `${path}.md`), "utf8");
}

export function readPage(path: ContentPath): ContentPage {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(readMarkdown(path));
  if (!match) throw new Error(`content/${path}.md needs a --- header.`);
  const data = parse(match[1]!) as Record<string, unknown>;
  const { title, description } = data;
  if (typeof title !== "string" || typeof description !== "string")
    throw new Error(`content/${path}.md needs a title and a description.`);
  const [intro, sections] = split(match[2]!, "## ");
  return { title, description, data, intro, sections };
}

// Splits Markdown at one heading level: the text before the first heading, then
// each heading with its text. Headings inside code blocks don't count.
export function split(markdown: string, heading: string): [string, Section[]] {
  const sections: Section[] = [];
  let intro = "";
  let code = false;
  for (const line of markdown.split("\n")) {
    if (line.startsWith("```")) code = !code;
    if (!code && line.startsWith(heading))
      sections.push({ title: line.slice(heading.length).trim(), body: "" });
    else if (sections.length) sections.at(-1)!.body += `${line}\n`;
    else intro += `${line}\n`;
  }
  return [
    intro.trim(),
    sections.map(({ title, body }) => ({ title, body: body.trim() })),
  ];
}

export const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

export function pageMetadata(path: ContentPath) {
  const { title, description } = readPage(path);
  const shared = shareMetadata(path, title, description);
  return {
    ...shared,
    alternates: {
      ...shared.alternates,
      types: { "text/markdown": `/${path}.md` },
    },
  };
}

export function section(page: ContentPage, title: string) {
  const found = page.sections.find((item) => item.title === title);
  if (!found) throw new Error(`"${page.title}" needs a "${title}" section.`);
  return found.body;
}

// Reads the first table in the text as one record per row.
export function table(markdown: string) {
  const rows = markdown
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .map((line) =>
      line
        .replace(/^\||\|\s*$/g, "")
        .split(/(?<!\\)\|/)
        .map((cell) => cell.trim().replaceAll("\\|", "|")),
    );
  const [names, , ...cells] = rows;
  if (!names || !cells.length) throw new Error("A page is missing its table.");
  return cells.map((row, index) => {
    if (row.length !== names.length)
      throw new Error(`Table row ${index + 1} has ${row.length} cells.`);
    return Object.fromEntries(names.map((name, at) => [name, row[at]!]));
  });
}
