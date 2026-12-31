import { longDay, readingMinutes, readPosts } from "./blog.ts";
import { readGuides } from "./content.ts";
import {
  codingAgents,
  connect,
  faq,
  fixes,
  hero,
  pricing,
  product,
} from "./homepage/content/site.ts";
import { features } from "./homepage/content/features.ts";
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
      link(hero.cta),
      link(hero.source),
      `Works with ${codingAgents.join(", ")}`,
      ...[product, features.heading, fixes].flatMap(heading),
      ...heading(connect),
      connect.tools
        .map(
          ({ name, text, soon }) =>
            `- ${name}${soon ? " (coming soon)" : ""}: ${text}`,
        )
        .join("\n"),
      ...heading(pricing),
      ...pricing.ways.flatMap(({ title, text, button, label }) => [
        `### ${label ? `${label}: ` : ""}${title}`,
        text,
        link(button),
      ]),
      ...heading(faq),
      ...faq.questions.flatMap(({ question, answer, link: more }) => [
        `### ${question}`,
        more ? answer.replace(more.label, link(more)) : answer,
      ]),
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

export function blogMarkdown() {
  const entries = readPosts().map((post) => {
    const { slug, topic, title, summary, author, date } = post;
    const name = link({ label: title, href: `/blog/${slug}.md` });
    return `- ${longDay(date)} · ${topic}: ${name} — ${summary} ${author} · ${readingMinutes(post)} min read`;
  });
  return `# Blog\n\n${entries.join("\n")}\n`;
}

export function informationMarkdown(path: string) {
  const { title, intro, updated, sections } = informationPages[path]!;
  return (
    [
      `# ${title}`,
      ...(path === "support"
        ? [
            `[${SUPPORT_EMAIL}](mailto:${SUPPORT_EMAIL})`,
            "Or read [the docs](https://docs.luxagent.dev).",
          ]
        : []),
      intro,
      updated,
      ...sections.map(sectionMarkdown),
    ]
      .filter(Boolean)
      .join("\n\n") + "\n"
  );
}
