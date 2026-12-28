"use client";

import { AnchorProvider, TOCItem, type TOCItemType } from "fumadocs-core/toc";

/** The headings of the page, beside the text. */
export function Contents({ items }: { items: TOCItemType[] }) {
  return (
    <AnchorProvider toc={items} single>
      <nav aria-label="On this page">
        <h2 className="text-[max(0.8125rem,12px)] font-medium leading-8 text-sub">
          On this page
        </h2>
        <ul>
          {items.map(({ url, title, depth }) => (
            <li key={url}>
              <TOCItem
                href={url}
                className={`block rounded-[0.25rem] py-1 text-[max(0.875rem,12px)] leading-[1.45] text-nav transition-colors duration-100 hover:text-ink data-[active=true]:text-ink ${depth > 2 ? "pl-3" : ""}`}
              >
                {title}
              </TOCItem>
            </li>
          ))}
        </ul>
      </nav>
    </AnchorProvider>
  );
}
