"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { SITE, SOURCE } from "../lib/site.ts";
import { GithubMark } from "./icons.tsx";
import { SearchButton } from "./search.tsx";

const LINK =
  "flex h-[2.375rem] items-center gap-2 rounded-[0.5rem] px-3.5 text-[max(1.125rem,16px)] font-medium leading-none transition-colors duration-150 hover:text-ink";

/**
 * The top bar of luxagent.dev (app/homepage/nav.tsx), with the same links in the
 * same places. Phones and tablets get the pages of the docs in its list.
 */
export function Bar({ logo, menu }: { logo: ReactNode; menu: ReactNode }) {
  const path = usePathname();
  const [listed, setListed] = useState(false);
  const burger = useRef<HTMLButtonElement>(null);
  const listId = useId();

  useEffect(() => setListed(false), [path]);
  useEffect(() => {
    if (!listed) return;
    const rest = document.getElementById("page")!;
    const wide = matchMedia("(min-width: 1024px)");
    const shut = () => setListed(false);
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      shut();
      burger.current?.focus();
    };
    document.documentElement.style.overflow = "hidden";
    rest.inert = true;
    wide.addEventListener("change", shut);
    document.addEventListener("keydown", key);
    return () => {
      document.documentElement.style.overflow = "";
      rest.inert = false;
      wide.removeEventListener("change", shut);
      document.removeEventListener("keydown", key);
    };
  }, [listed]);

  return (
    <header className="no-print fixed inset-x-0 top-0 z-50 border-b border-line bg-page font-ui">
      <a
        href="#content"
        className="absolute -top-24 left-5 z-10 rounded-[0.5rem] bg-strong px-4 py-3 font-medium text-strong-ink focus:top-2"
      >
        Skip to content
      </a>
      <div className="mx-auto flex h-16 max-w-[90rem] items-center gap-8 px-5 sm:px-6">
        <a
          href={SITE}
          aria-label="Lux home"
          className="flex min-h-11 shrink-0 items-center gap-2.5 rounded-[0.25rem] text-ink"
        >
          {logo}
          <span
            aria-hidden="true"
            className="font-serif text-[1.375rem] leading-[1.5] tracking-[-0.035em]"
          >
            Lux
          </span>
        </a>
        <nav aria-label="Primary" className="hidden items-center lg:flex">
          <Link href="/" className={`${LINK} text-ink`}>
            Docs
          </Link>
          <a href={`${SITE}/blog`} className={`${LINK} text-nav`}>
            Blog
          </a>
        </nav>
        <div className="ml-auto flex items-center gap-2">
          <SearchButton compact />
          <a
            href={SOURCE}
            target="_blank"
            rel="noopener"
            aria-label="Lux on GitHub"
            className="grid size-[2.375rem] place-items-center rounded-[0.5rem] text-nav transition-colors duration-150 hover:text-ink max-lg:hidden"
          >
            <GithubMark />
          </a>
          <a
            href={`${SITE}/sign-in`}
            className={`${LINK} text-nav max-lg:hidden`}
          >
            Sign in
          </a>
          <a
            href={`${SITE}/sign-up`}
            className="flex h-11 items-center whitespace-nowrap rounded-[0.5rem] bg-strong px-3.5 text-[max(1.125rem,16px)] font-medium leading-none text-strong-ink transition-colors duration-200 hover:bg-strong-hover sm:px-4 lg:h-[2.375rem]"
          >
            Get started
          </a>
          <button
            ref={burger}
            type="button"
            aria-label="Menu"
            aria-expanded={listed}
            aria-controls={listId}
            onClick={() => setListed((on) => !on)}
            className="group relative -mr-3 size-11 shrink-0 cursor-pointer rounded-[0.5rem] lg:hidden"
          >
            {[
              "-translate-y-1 group-aria-expanded:rotate-45",
              "translate-y-1 group-aria-expanded:-rotate-45",
            ].map((turn) => (
              <span
                key={turn}
                aria-hidden="true"
                className={`absolute left-3 top-[calc(50%-0.75px)] h-[1.5px] w-5 rounded-[1px] bg-ink transition-transform duration-200 group-aria-expanded:translate-y-0 ${turn}`}
              />
            ))}
          </button>
        </div>
      </div>
      <div
        id={listId}
        hidden={!listed}
        className="absolute inset-x-0 top-16 h-[calc(100dvh-4rem)] overflow-y-auto overscroll-contain bg-page px-2.5 pb-10 pt-4 sm:px-3.5 lg:hidden"
        onClick={(event) => {
          if ((event.target as Element).closest("a")) setListed(false);
        }}
      >
        {menu}
        <ul className="mt-7 border-t border-line pt-4">
          {[
            ["Blog", `${SITE}/blog`],
            ["Lux on GitHub", SOURCE],
            ["Sign in", `${SITE}/sign-in`],
          ].map(([label, href]) => (
            <li key={label}>
              <a
                href={href}
                className="flex min-h-11 items-center rounded-[0.5rem] px-2.5 text-[max(0.9375rem,13px)] font-medium text-nav hover:text-ink"
              >
                {label}
              </a>
            </li>
          ))}
        </ul>
      </div>
    </header>
  );
}
