import type { ReactNode } from "react";
import { ActionLink } from "../action-link.tsx";
import { pageLinks } from "../content/site.ts";
import type { LinkTo } from "../content/types.ts";
import { Icon } from "../icons.tsx";
import { Container } from "../ui.tsx";

/** Pages that belong together. Each one lists the others. */
export type PageGroup = {
  label: string;
  links: LinkTo[];
  /** Leaves the label to screen readers, where the links say enough. */
  quiet?: boolean;
};

/**
 * The one layout for pages people read. The title, the text and the footer share the
 * homepage's left edge. The other pages of the group sit beside the text, or after it on a phone.
 * A short page still fills the window, so the footer starts below it on every page.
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
  children: ReactNode;
}) {
  const docs = pageLinks.find(({ href }) => href === "/docs");
  return (
    <main className="min-h-svh">
      <Container className="pb-20 pt-32 lg:pb-[7.5rem] lg:pt-44">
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
                {[
                  ...(docs && group.label === "Guides" ? [docs] : []),
                  ...group.links,
                ].map((link) => {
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
      </Container>
    </main>
  );
}
