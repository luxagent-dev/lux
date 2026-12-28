"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { NavigationGroup } from "../lib/navigation.ts";

/** Every page by group. The page that is open has the chosen look. */
export function PageList({ groups }: { groups: NavigationGroup[] }) {
  const path = usePathname();
  return (
    <nav aria-label="Documentation" className="font-ui">
      {groups.map(({ title, pages }) => (
        <div key={title} className="mb-7 last:mb-0">
          <h2 className="px-2.5 text-[max(0.8125rem,12px)] font-medium leading-8 text-sub">
            {title}
          </h2>
          <ul>
            {pages.map((page) => (
              <li key={page.title}>
                {page.href ? (
                  <Link
                    href={page.href}
                    aria-current={path === page.href ? "page" : undefined}
                    className="flex min-h-11 items-center rounded-[0.5rem] px-2.5 text-[max(0.9375rem,13px)] font-medium text-nav transition-colors duration-100 hover:text-ink aria-[current=page]:bg-active aria-[current=page]:text-ink lg:min-h-8"
                  >
                    {page.title}
                  </Link>
                ) : (
                  <span className="flex min-h-11 items-center px-2.5 text-[max(0.9375rem,13px)] text-sub lg:min-h-8">
                    {page.title}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}
