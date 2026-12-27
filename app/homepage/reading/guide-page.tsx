import type { ReactNode } from "react";
import type { ContentPath } from "../../content-pages.ts";
import type { ContentPage } from "../../content.ts";
import { footer } from "../content/site.ts";
import { Prose } from "./prose.tsx";
import { ReadingPage } from "./reading-page.tsx";

const guides = footer.columns.find(({ title }) => title === "Guides")!;

// A guide reads in the order of its Markdown file. `demos` replaces a section's
// text with something to use, under the same heading.
export function GuidePage({
  path,
  page,
  demos,
}: {
  path: ContentPath;
  page: ContentPage;
  demos: Record<string, ReactNode>;
}) {
  for (const title of Object.keys(demos))
    if (!page.sections.some((item) => item.title === title))
      throw new Error(`"${page.title}" needs a "${title}" section.`);
  return (
    <ReadingPage
      path={path}
      title={page.title}
      lead={<Prose className="[&>p]:mt-0">{page.intro}</Prose>}
      group={{ label: guides.title, links: guides.links }}
    >
      {page.sections.map(({ title, body }) =>
        title in demos ? (
          <section key={title}>{demos[title]}</section>
        ) : (
          <Prose key={title}>{`## ${title}\n\n${body}`}</Prose>
        ),
      )}
    </ReadingPage>
  );
}
