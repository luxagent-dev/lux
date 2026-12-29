import type { ReactNode } from "react";
import { ActionLink } from "../action-link.tsx";
import type { LinkTo } from "../content/types.ts";
import { Icon } from "../icons.tsx";
import { Container } from "../ui.tsx";
import {
  blockMarkdown,
  sectionHeading,
  type PublicPage,
} from "../../information.ts";
import { LegalNavigation } from "./legal-navigation.tsx";
import { Table } from "./table.tsx";
import { COLUMN, Prose } from "./prose.tsx";

/** Pages that belong together. Each one lists the others. */
export type PageGroup = {
  label: string;
  links: LinkTo[];
  /** Leaves the label to screen readers, where the links say enough. */
  quiet?: boolean;
};

/**
 * The one layout for pages people read: one column in the middle, where the title and the text
 * share their left edge. A page of a group is wider, with the others beside the text, or after it
 * on a phone. On a short page the footer still ends the window.
 */
export function ReadingPage({
  path,
  title,
  lead,
  group,
  children,
}: {
  path: string;
  title: string;
  lead?: ReactNode;
  group?: PageGroup;
  children?: ReactNode;
}) {
  return (
    <main className="reading">
      <Container wide={!group} className="pb-20 pt-32 lg:pb-[7.5rem] lg:pt-44">
        <div className={group ? "" : COLUMN}>
          <header className="max-w-[44rem]">
            <h1
              id="content"
              tabIndex={-1}
              className="serif text-[2.375rem] leading-[1.06] text-ink outline-none sm:text-[3rem] lg:text-[3.5rem]"
            >
              {title}
            </h1>
            {lead && (
              <div className="mt-5 max-w-[38rem] text-[1.125rem] font-medium leading-[1.75rem] text-muted lg:text-[1.25rem] lg:leading-[1.875rem]">
                {lead}
              </div>
            )}
          </header>
          <div
            className={
              group
                ? "lg:grid lg:grid-cols-[minmax(0,1fr)_15rem] lg:gap-16 xl:gap-24"
                : ""
            }
          >
            <article className="min-w-0">{children}</article>
            {group && (
              <nav
                aria-label={group.label}
                className="mt-20 border-t border-[#1b1b1b] pt-8 lg:sticky lg:top-28 lg:mt-14 lg:self-start lg:border-t-0 lg:pt-0"
              >
                <p
                  className={
                    group.quiet
                      ? "sr-only"
                      : "text-[1rem] font-medium leading-6 text-[#a4a4a2]"
                  }
                >
                  {group.label}
                </p>
                <ul className="mt-1">
                  {group.links.map((link) => {
                    const here = link.href === `/${path}`;
                    return (
                      <li key={link.href}>
                        <ActionLink
                          to={link}
                          current={here}
                          className={`flex min-h-11 items-center justify-between gap-4 text-[1.0625rem] font-medium leading-6 transition-colors hover:text-white max-lg:border-b max-lg:border-line lg:min-h-9 ${here ? "text-ink" : "text-[#a4a4a2]"}`}
                        >
                          {link.label}
                          <Icon
                            name="chevron"
                            className="size-[1.25rem] shrink-0 text-[#858585] lg:hidden"
                          />
                        </ActionLink>
                      </li>
                    );
                  })}
                </ul>
              </nav>
            )}
          </div>
        </div>
      </Container>
    </main>
  );
}

// Keep the section addresses readers get from the original Markdown.
const previousIds: Record<string, string> = {
  "account-and-payments": "account-and-payment-data",
  "projects-and-runs": "test-data-and-evidence",
  "who-receives-information": "service-providers",
  "security-and-access": "credentials-and-access",
  "how-long-we-keep-information": "retention-and-requests",
};

export function LegalPage({ path, page }: { path: string; page: PublicPage }) {
  const headings = page.sections.map(([title]) => sectionHeading(title));
  return (
    <LegalNavigation path={path} headings={headings}>
      <main className="mx-auto max-w-[50rem] px-5 pb-16 pt-8 sm:px-8 lg:px-12">
        <p>Legal</p>
        <article className="reading-column text-[0.9375rem] leading-[1.625rem]">
          <h1
            id="content"
            tabIndex={-1}
            className="serif mt-3 text-[2rem] leading-[1.1] sm:text-[2.5rem]"
          >
            {page.title}
          </h1>
          <p className="mt-3 leading-6">
            {page.intro && page.intro + " "}
            {page.updated}
            {page.intro && "."}
          </p>
          {page.sections.map(([title, ...blocks], index) => {
            const { id, subheading } = headings[index]!;
            const Heading = subheading ? "h3" : "h2";
            return (
              <section
                key={id}
                id={previousIds[id]}
                className={subheading ? "mt-6" : "mt-11"}
              >
                <Heading
                  id={id}
                  className={
                    subheading
                      ? "font-[650] leading-6"
                      : "text-[1.125rem] font-[650] leading-7"
                  }
                >
                  {title}
                </Heading>
                {blocks.map((block, i) =>
                  typeof block === "object" && "rows" in block ? (
                    <Table
                      key={i}
                      head={block.rows[0]!}
                      rows={block.rows.slice(1)}
                    />
                  ) : (
                    <Prose key={i} className="legal-copy">
                      {blockMarkdown(block)}
                    </Prose>
                  ),
                )}
              </section>
            );
          })}
        </article>
      </main>
    </LegalNavigation>
  );
}
