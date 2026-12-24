import type { ReactNode } from "react";
import type { ContentPage } from "./content";
import styles from "./evidence.module.css";
import { Prose } from "./prose";
import { SitePage } from "./site-frame";

// A guide reads in the order of its Markdown file. `demos` replaces a section's
// text with something to use, under the same heading.
export function GuidePage({
  page,
  demos,
}: {
  page: ContentPage;
  demos: Record<string, ReactNode>;
}) {
  for (const title of Object.keys(demos))
    if (!page.sections.some((item) => item.title === title))
      throw new Error(`"${page.title}" needs a "${title}" section.`);
  return (
    <SitePage>
      <main className={`${styles.page} ${styles.guide}`}>
        <header className={styles.head}>
          <h1>{page.title}</h1>
          <Prose className={styles.lead}>{page.intro}</Prose>
        </header>
        {page.sections.map(({ title, body }) =>
          title in demos ? (
            <section key={title}>{demos[title]}</section>
          ) : (
            <Prose key={title}>{`## ${title}\n\n${body}`}</Prose>
          ),
        )}
      </main>
    </SitePage>
  );
}
