"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Icon } from "../../../docs/components/icons.tsx";
import {
  savedColorScheme,
  setColorScheme,
  useColorScheme,
} from "../../../web/color-scheme.ts";
import { THEME_CHANGE_EVENT } from "../../../web/theme-script.ts";
import { PublicLink } from "../action-link.tsx";
import { LogoMark } from "../ui.tsx";

type Heading = { id: string; title: string; subheading: boolean };
const pages = [
  ["privacy", "Privacy"],
  ["terms", "Terms"],
] as const;

function Theme() {
  const [choice, choose] =
    useState<ReturnType<typeof savedColorScheme>>("system");
  useEffect(() => {
    const read = () => choose(savedColorScheme());
    read();
    addEventListener(THEME_CHANGE_EVENT, read);
    addEventListener("storage", read);
    return () => {
      removeEventListener(THEME_CHANGE_EVENT, read);
      removeEventListener("storage", read);
    };
  }, []);
  return (
    <fieldset className="mt-auto flex gap-2 border-t p-2">
      <legend className="sr-only">Theme</legend>
      {(
        [
          ["dark", "moon", "Dark"],
          ["light", "sun", "Light"],
          ["system", "computer", "System"],
        ] as const
      ).map(([value, icon, label]) => (
        <button
          key={value}
          type="button"
          aria-pressed={choice === value}
          onClick={() => setColorScheme(value, { updateAddress: false })}
          className="flex h-11 flex-1 items-center justify-center gap-1 rounded-[0.5rem] lg:h-8"
        >
          <Icon name={icon} className="size-3.5" />
          {label}
        </button>
      ))}
    </fieldset>
  );
}

function Drawer({
  side,
  label,
  children,
}: {
  side: "left" | "right";
  label: string;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDialogElement>(null);
  const tip = useId();
  const left = side === "left";
  useEffect(() => {
    const wide = matchMedia(
      left ? "(min-width: 1024px)" : "(min-width: 1280px)",
    );
    const close = () => panel.current?.close();
    wide.addEventListener("change", close);
    return () => wide.removeEventListener("change", close);
  }, [left]);
  return (
    <div className={left ? "lg:hidden" : "xl:hidden"}>
      <button
        type="button"
        aria-label={label}
        aria-describedby={tip}
        aria-haspopup="dialog"
        className="grid size-11 place-items-center rounded-[0.5rem]"
        onClick={() => panel.current?.showModal()}
      >
        <Icon name={left ? "menu" : "right"} className="size-5" />
      </button>
      <span id={tip} role="tooltip" className={left ? "left-1" : "right-1"}>
        {label}
      </span>
      <dialog
        ref={panel}
        aria-label={label}
        className={left ? "mr-auto" : "ml-auto"}
        onClick={(event) => {
          if (
            event.target === event.currentTarget ||
            (event.target instanceof Element && event.target.closest("a"))
          )
            panel.current?.close();
        }}
      >
        <div className="flex min-h-full flex-col">
          <button
            className="flex h-14 items-center gap-2 border-b px-5"
            type="button"
            onClick={() => panel.current?.close()}
          >
            <Icon name={left ? "close" : "back"} className="size-5" />
            {left ? "Close" : "Back"}
          </button>
          {children}
        </div>
      </dialog>
    </div>
  );
}

export function LegalNavigation({
  path,
  headings,
  children,
}: {
  path: string;
  headings: Heading[];
  children: ReactNode;
}) {
  const mode = useColorScheme();
  const end = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState(headings[0]?.id);
  useEffect(() => {
    const visible = new Set<string>();
    let atEnd = false;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.target === end.current) atEnd = entry.isIntersecting;
          else if (entry.isIntersecting) visible.add(entry.target.id);
          else visible.delete(entry.target.id);
        }
        // The last heading may never reach the top of the window.
        const section = atEnd
          ? headings.at(-1)
          : headings.find(({ id }) => visible.has(id));
        if (section) setCurrent(section.id);
      },
      { rootMargin: "-64px 0px 1px" },
    );
    observer.observe(end.current!);
    for (const { id } of headings)
      observer.observe(document.getElementById(id)!);
    return () => observer.disconnect();
  }, [headings]);
  const links = pages.map(([slug, name]) => (
    <PublicLink
      key={slug}
      href={`/${slug}`}
      aria-current={path === slug ? "page" : undefined}
    >
      {name}
    </PublicLink>
  ));
  const account = (
    <>
      <div className="for-visitors">
        <a href="/sign-up">Get started</a>
      </div>
      <div className="for-members">
        <PublicLink href="/">Dashboard</PublicLink>
      </div>
    </>
  );
  const sidebar = (
    <>
      <PublicLink
        href="/"
        aria-label="Lux home"
        className="flex h-16 shrink-0 items-center gap-2 px-4"
      >
        <LogoMark size={26} />
        <span className="serif text-[1.25rem]">Lux</span>
      </PublicLink>
      <nav aria-label="Legal and help" className="px-2 pb-6 pt-3">
        <p>Legal</p>
        {links}
        <p className="mt-6">Help</p>
        <a href="https://docs.luxagent.dev">Docs</a>
        <PublicLink href="/support">Contact support</PublicLink>
      </nav>
      <nav aria-label="Account" className="px-2 pb-6 lg:hidden">
        <div className="for-visitors">
          <a href="/sign-in">Sign in</a>
        </div>
        <div className="min-[23.4375rem]:hidden">{account}</div>
      </nav>
      <Theme />
    </>
  );
  const outline = (
    <nav aria-label="On this page" className="px-4 py-6">
      <p className="mb-1">On this page</p>
      {headings.map(({ id, title, subheading }) => (
        <a
          key={id}
          href={`#${id}`}
          className={subheading ? "ml-3" : ""}
          aria-current={current === id ? "location" : undefined}
        >
          {title}
        </a>
      ))}
    </nav>
  );
  return (
    <div className="legal grid min-h-dvh grid-cols-[minmax(0,1fr)] lg:grid-cols-[15.5rem_minmax(0,1fr)] xl:grid-cols-[15.5rem_minmax(0,1fr)_17rem]">
      <meta
        name="theme-color"
        content={mode === "light" ? "#ffffff" : "#0a0a0a"}
      />
      <a className="bar-skip" href="#content">
        Skip to content
      </a>
      <aside className="sticky top-0 hidden h-dvh flex-col overflow-y-auto border-r lg:flex">
        {sidebar}
      </aside>
      <div>
        <header className="sticky top-0 flex h-14 items-center gap-1 border-b px-1 lg:h-[3.25rem] lg:px-4">
          <Drawer side="left" label="Open navigation">
            {sidebar}
          </Drawer>
          <nav aria-label="Legal" className="flex gap-1">
            {links}
          </nav>
          <div className="ml-auto">{account}</div>
          <Drawer side="right" label="On this page">
            {outline}
          </Drawer>
        </header>
        {children}
        <div ref={end} />
      </div>
      <aside className="sticky top-0 hidden h-dvh overflow-y-auto border-l xl:block">
        {outline}
      </aside>
    </div>
  );
}
