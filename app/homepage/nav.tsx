"use client";

import { usePathname } from "next/navigation";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { hrefFrom, PublicLink, SiteLink, useAtHome } from "./action-link.tsx";
import type { BarLink, LinkTo } from "./content/types.ts";
import { useKeptPlace } from "./kept-place.ts";
import { Mark } from "./marks.tsx";
import { LogoMark } from "./ui.tsx";

/**
 * One bar across the top of every public page. The phone homepage stays opaque. Other bars
 * gain a background as the page scrolls. Phones and tablets get the links in a list.
 */
export function Nav({
  brand,
  links,
  github,
  signIn,
  start,
  dashboard,
}: {
  brand: string;
  links: BarLink[];
  /** Only its mark on wide screens, and with the word in the list. */
  github: BarLink;
  signIn: LinkTo;
  start: LinkTo;
  /** Instead of the two before, for someone who is signed in. */
  dashboard: LinkTo;
}) {
  const path = usePathname();
  const atHome = useAtHome();
  useKeptPlace(path);

  const [scrolled, setScrolled] = useState(false);
  const [listed, setListed] = useState(false);
  const burger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();

  useEffect(() => {
    const read = () => setScrolled(window.scrollY > 8);
    const wide = window.matchMedia("(min-width: 1024px)");
    const sync = () => {
      window.removeEventListener("scroll", read);
      if (atHome && !wide.matches) return;
      read();
      window.addEventListener("scroll", read, { passive: true });
    };
    sync();
    wide.addEventListener("change", sync);
    return () => {
      wide.removeEventListener("change", sync);
      window.removeEventListener("scroll", read);
    };
  }, [atHome]);

  useLayoutEffect(() => {
    setListed(false);
  }, [path]);

  useLayoutEffect(() => {
    if (!listed) return;
    const root = document.documentElement;
    const rest = [
      ...document.querySelectorAll<HTMLElement>(
        ".landing > :not(header, script)",
      ),
    ];
    const wide = window.matchMedia("(min-width: 1024px)");
    const shut = () => setListed(false);
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      shut();
    };
    root.style.overflow = "hidden";
    for (const el of rest) el.inert = true;
    const trigger = burger.current;
    list.current?.querySelector("a")?.focus();
    wide.addEventListener("change", shut);
    document.addEventListener("keydown", key);
    return () => {
      trigger?.focus({ preventScroll: true });
      root.style.overflow = "";
      for (const el of rest) el.inert = false;
      wide.removeEventListener("change", shut);
      document.removeEventListener("keydown", key);
    };
  }, [listed]);

  return (
    <header
      className="bar"
      data-home={atHome || undefined}
      data-solid={scrolled || listed || undefined}
      data-listed={listed || undefined}
    >
      <a href="#content" className="bar-skip">
        Skip to content
      </a>
      <nav aria-label="Primary" className="bar-box wide">
        <PublicLink
          href={hrefFrom(atHome, "#top")}
          aria-label={atHome ? `${brand}, back to top` : `${brand} home`}
          onClick={() => setListed(false)}
          className="bar-logo"
        >
          <LogoMark size={28} />
          <span className="serif wordmark" aria-hidden="true">
            {brand}
          </span>
        </PublicLink>
        <div className="bar-links">
          {links.map((link) => (
            <SiteLink key={link.href} to={link} className="bar-link" />
          ))}
        </div>
        <div className="bar-account">
          <PublicLink
            href={github.href}
            target="_blank"
            rel="noopener"
            aria-label={`${brand} on ${github.label}, opens in a new tab`}
            className="bar-link bar-github"
          >
            <Mark id={github.mark!} className="bar-mark" />
          </PublicLink>
          <a href={signIn.href} className="bar-link bar-sign-in for-visitors">
            {signIn.label}
          </a>
          <a href={start.href} className="bar-start for-visitors">
            {start.label}
          </a>
          <a href={dashboard.href} className="bar-start for-members">
            {dashboard.label}
          </a>
          <button
            ref={burger}
            type="button"
            aria-label="Menu"
            aria-expanded={listed}
            aria-controls={listId}
            onClick={() => setListed((on) => !on)}
            className="bar-burger"
          >
            <span aria-hidden="true" />
            <span aria-hidden="true" />
          </button>
        </div>
      </nav>
      <div ref={list} id={listId} className="bar-list" inert={!listed}>
        <ul onClick={() => setListed(false)}>
          {[...links, github].map((link) => (
            <li key={link.href}>
              <SiteLink to={link} marked />
            </li>
          ))}
          <li className="for-visitors">
            <a href={signIn.href}>{signIn.label}</a>
          </li>
          <li className="bar-more for-visitors">
            <a href={start.href}>{start.label}</a>
          </li>
          <li className="bar-more for-members">
            <a href={dashboard.href}>{dashboard.label}</a>
          </li>
        </ul>
      </div>
    </header>
  );
}
