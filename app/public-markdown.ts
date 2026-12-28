import { readGuides } from "./content.ts";
import { includeHomePricing } from "./content-pages.ts";
import {
  features,
  hero,
  how,
  pricing,
  product,
} from "./homepage/content/site.ts";
import type { Heading, LinkTo } from "./homepage/content/types.ts";
import {
  informationPages,
  sectionMarkdown,
  SUPPORT_EMAIL,
} from "./information.ts";
import { siteOrigin } from "./site-origin.ts";

const link = ({ label, href }: LinkTo) =>
  `[${label}](${new URL(href, siteOrigin)})`;
const heading = ({ title, rest, text }: Heading) => [
  `## ${[title, rest].filter(Boolean).join(" ")}`,
  text,
];

export function homeMarkdown() {
  return (
    [
      `# ${hero.title.join(" ")}`,
      hero.text,
      link(hero.cta),
      ...heading(product),
      ...heading(how),
      ...how.steps.flatMap(({ title, text, you }) => [
        `### ${title}`,
        text,
        you,
      ]),
      ...heading(features),
      ...features.cells.flatMap((cell) => [
        `### ${cell.title}`,
        ...(cell.kind === "rows"
          ? [
              cell.lead,
              ...cell.rows.map(({ name, value }) => `- ${name}: ${value}`),
            ]
          : cell.kind === "list"
            ? cell.items.map(({ text }) => `- ${text}`)
            : [cell.message, cell.button]),
        cell.end.text,
      ]),
      ...(includeHomePricing
        ? [
            ...heading(pricing),
            ...pricing.ways.flatMap(({ title, text, button }) => [
              `### ${title}`,
              text,
              link(button),
            ]),
          ]
        : []),
    ]
      .filter(Boolean)
      .join("\n\n") + "\n"
  );
}

export function guidesMarkdown() {
  const entries = readGuides().map(
    ({ title, href, summary }) =>
      `- ${link({ label: title, href: `${href}.md` })} — ${summary}`,
  );
  return `# Guides\n\n${entries.join("\n")}\n`;
}

export function informationMarkdown(path: string) {
  const { title, updated, sections } = informationPages[path]!;
  return (
    [
      `# ${title}`,
      path === "support" && `[${SUPPORT_EMAIL}](mailto:${SUPPORT_EMAIL})`,
      updated,
      ...sections.map(sectionMarkdown),
    ]
      .filter(Boolean)
      .join("\n\n") + "\n"
  );
}
