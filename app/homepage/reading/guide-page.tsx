import type { ReactNode } from "react";
import {
  contentPages,
  guidePaths,
  type ContentPath,
} from "../../content-pages.ts";
import type { ContentPage } from "../../content.ts";
import { Prose } from "./prose.tsx";
import { ReadingPage } from "./reading-page.tsx";

const shortLabels: Partial<Record<ContentPath, string>> = {
  "guides/investigate-a-repository": "Find bugs in a repository",
  "guides/preview-deployments": "Test pull requests",
  "guides/beyond-code-review": "Outside the pull request",
  "guides/keep-bugs-fixed": "Keep a bug fixed",
  "guides/claude-code-and-codex": "Claude Code and Codex",
};

const guides = [
  { label: "All guides", href: "/guides" },
  ...guidePaths.map((path) => ({
    label: shortLabels[path] ?? contentPages[path],
    href: `/${path}`,
  })),
];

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
      group={{ label: "Guides", links: guides }}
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
