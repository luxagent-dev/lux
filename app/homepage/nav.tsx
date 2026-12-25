"use client";

import { usePathname } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { hrefFrom, PublicLink, useAtHome } from "./action-link.tsx";
import { useKeptPlace } from "./kept-place.ts";
import { useGlide } from "./motion.tsx";
import { LogoMark } from "./ui.tsx";

type Section = { id: string; nav?: string };
type Action = { label: string; href: string };

/** Where the pills join on the way down and part on the way up. Far apart, so a small wobble never flips them. */
const JOIN = 120;
const PART = 24;

/** Three pills that join into one bar once the page is scrolled, and part again at the top. */
export function Nav({
  brand,
  sections,
  pages,
  signIn,
  start,
  dashboard,
}: {
  brand: string;
  sections: Section[];
  /** Other pages, after the sections. */
  pages: Action[];
  signIn: Action;
  /** Only where there is room for it. */
  start: Action;
  /** Instead of the two before, for someone who is signed in. */
  dashboard: Action;
}) {
  const path = usePathname();
  const atHome = useAtHome();
  useKeptPlace(path);
  const items = [
    ...sections
      .filter((s) => s.nav)
      .map((s) => ({
        id: s.id,
        label: s.nav!,
        href: `#${s.id}`,
      })),
    ...pages.map((page) => ({ ...page, id: page.href.slice(1) })),
  ];
  /** The page in the bar that this is. */
  const open = items.find(({ href }) => path === href)?.id ?? null;
  const [docked, setDocked] = useState(false);
  /** Nothing is lit until one of the sections is what the visitor is looking at. */
  const [current, setCurrent] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const links = useRef<HTMLDivElement>(null);
  // while a click is scrolling the page, sections passed on the way do not light up
  const travelling = useRef(0);
  const here = useRef(current);

  const lit = atHome ? current : open;
  useGlide(links, preview ?? lit);

  // Following a link must not move the bar. It stays joined at the top of the next page
  // until the visitor scrolls, and then follows the page again.
  const arrived = useRef(path);
  const held = useRef(false);
  useLayoutEffect(() => {
    if (arrived.current === path) return;
    arrived.current = path;
    held.current = true;
    here.current = null;
    setCurrent(null);
    setPreview(null);
  }, [path]);

  // Smooth scrolling starts only once the page has settled. During a reload it would carry the page off
  // to the address's #section, over the place the browser had just put back.
  useEffect(() => {
    const smooth = () =>
      window.setTimeout(
        () => document.documentElement.setAttribute("data-smooth", ""),
        300,
      );
    if (document.readyState === "complete") {
      const timer = smooth();
      return () => clearTimeout(timer);
    }
    window.addEventListener("load", smooth, { once: true });
    return () => window.removeEventListener("load", smooth);
  }, []);

  useEffect(() => {
    let raf = 0;
    const read = () => {
      raf = 0;
      const y = window.scrollY;
      if (y > JOIN) held.current = false;
      setDocked((d) => (d ? held.current || y > PART : y > JOIN));
    };
    const onScroll = () => {
      raf ||= requestAnimationFrame(read);
    };
    onScroll();
    const arrive = () => {
      clearTimeout(travelling.current);
      travelling.current = 0;
      setCurrent(here.current);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("scrollend", arrive);
    // A section without a link of its own keeps the one before it lit. Above and below the sections nothing is.
    const lights = new Map<string, string | null>();
    let last: string | null = null;
    for (const s of sections) {
      if (s.nav) last = s.id;
      lights.set(s.id, last);
    }
    // the section that crosses a line two fifths down the window
    const crossing = new Set<string>();
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) crossing.add(e.target.id);
          else crossing.delete(e.target.id);
        }
        const id = [...crossing].at(-1);
        here.current = id ? (lights.get(id) ?? null) : null;
        if (!travelling.current) setCurrent(here.current);
      },
      { rootMargin: "-40% 0px -59% 0px" },
    );
    for (const id of lights.keys()) {
      const el = document.getElementById(id);
      if (el) io.observe(el);
    }
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("scrollend", arrive);
      io.disconnect();
    };
  }, [sections, path]);

  // If there are more links than fit, keep the active one in view.
  useEffect(() => {
    const box = links.current;
    const el = box?.querySelector<HTMLElement>(`[data-glide="${lit}"]`);
    if (!box || !el || box.scrollWidth <= box.clientWidth) return;
    box.scrollTo({
      left: el.offsetLeft - (box.clientWidth - el.offsetWidth) / 2,
      behavior: "smooth",
    });
  }, [lit]);

  const choose = (id: string | null) => {
    setPreview(null);
    setCurrent(id);
    clearTimeout(travelling.current);
    // normally "scrollend" clears this; the timer is for browsers without it
    travelling.current = window.setTimeout(() => {
      travelling.current = 0;
      setCurrent(here.current);
    }, 1600);
  };

  return (
    <header className="nav" data-docked={docked || undefined}>
      <a href="#content" className="nav-skip">
        Skip to content
      </a>
      <nav aria-label="Primary" className="nav-bar">
        <span className="nav-plate" aria-hidden="true" />
        <PublicLink
          href={hrefFrom(atHome, "#top")}
          aria-label={atHome ? `${brand}, back to top` : `${brand} home`}
          onClick={atHome ? () => choose(null) : undefined}
          className="nav-pill nav-logo"
        >
          <LogoMark size={28} />
          <span className="nav-word" aria-hidden="true">
            <span className="serif wordmark">{brand}</span>
          </span>
        </PublicLink>
        {items.length > 0 && (
          <div
            className={`nav-pill nav-links ${pages.length ? "" : "for-visitors"}`}
          >
            <div
              ref={links}
              className="nav-track"
              onPointerLeave={() => setPreview(null)}
              onBlur={() => setPreview(null)}
            >
              <span
                className="glide rounded-[0.4375rem] bg-[#232323]"
                aria-hidden="true"
              />
              {items.map(({ id, label, href }) => (
                <PublicLink
                  key={id}
                  href={hrefFrom(atHome, href)}
                  data-glide={id}
                  data-section={id}
                  data-lit={(preview ?? lit) === id || undefined}
                  aria-current={
                    lit !== id ? undefined : id === open ? "page" : "true"
                  }
                  onPointerEnter={(e) =>
                    e.pointerType === "mouse" && setPreview(id)
                  }
                  onFocus={(e) =>
                    e.currentTarget.matches(":focus-visible") && setPreview(id)
                  }
                  onClick={
                    atHome && href.startsWith("#")
                      ? () => choose(id)
                      : undefined
                  }
                  className={`nav-link ${href.startsWith("#") ? "for-visitors" : ""}`}
                >
                  {label}
                </PublicLink>
              ))}
            </div>
          </div>
        )}
        <div className="nav-pill nav-account">
          <a href={signIn.href} className="nav-link for-visitors">
            {signIn.label}
          </a>
          <a href={start.href} className="nav-start for-visitors">
            {start.label}
          </a>
          <a href={dashboard.href} className="nav-start for-members">
            {dashboard.label}
          </a>
        </div>
      </nav>
    </header>
  );
}
