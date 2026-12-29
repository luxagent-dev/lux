"use client";

import { usePathname } from "next/navigation";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { navigation, type NavigationPage } from "../lib/navigation.ts";
import { SITE, SOURCE } from "../lib/site.ts";
import { Glide } from "./glide.tsx";
import { Icon, type IconName } from "./icons.tsx";
import { DocsLink } from "./link.tsx";
import { ICON_BUTTON, LABEL, SIDEBAR_TEXT } from "./look.ts";
import { isPlain, useReachedHeading } from "./reading.ts";
import { SearchButton, openSearch } from "./search.tsx";
import { useShell } from "./shell.tsx";
import { ThemeChoice } from "./theme.tsx";

const ROW =
  "flex h-7 w-full items-center rounded-[0.5rem] text-nav transition-colors duration-150 hover:text-ink data-[open=true]:bg-active data-[open=true]:text-ink max-lg:h-11";

/** One page, and the group below it if it has one. */
function Row({ page }: { page: NavigationPage }) {
  const path = usePathname();
  const heading = useReachedHeading();
  const id = useId();
  const { title, href, icon, logo, children = [] } = page;
  const here = path === href;
  const at = children.findIndex((child) => {
    const [to, part] = child.href.split("#");
    return part ? here && part === heading : path === to;
  });
  const within = here || at >= 0;
  const [open, setOpen] = useState(within);
  // The group opens when someone gets inside it, and stays as they leave it.
  useEffect(() => {
    if (within) setOpen(true);
  }, [within]);
  const marked = here && (at < 0 || !open);
  return (
    <li>
      <div className="relative">
        <DocsLink
          href={href}
          data-row
          data-glide
          data-group={children.length ? id : undefined}
          data-open={marked}
          aria-current={here ? "page" : undefined}
          onClick={() => children.length && setOpen(true)}
          className={`${ROW} gap-2 pl-3 ${children.length ? "pr-9" : "pr-2"}`}
        >
          {logo ? (
            <span
              aria-hidden="true"
              className="size-4 shrink-0"
              style={
                here && logo !== "github"
                  ? {
                      background: `url(/connections/${logo}.svg) center / contain no-repeat`,
                    }
                  : {
                      mask: `url(/connections/${logo}.svg) center / contain no-repeat`,
                      backgroundColor: here
                        ? "light-dark(black, white)"
                        : "currentColor",
                    }
              }
            />
          ) : (
            <Icon name={icon as IconName} className="size-4" />
          )}
          <span className="truncate">{title}</span>
        </DocsLink>
        {children.length > 0 && (
          <button
            type="button"
            id={id}
            aria-label={`${open ? "Hide" : "Show"} ${title} pages`}
            aria-expanded={open}
            aria-controls={`${id}-list`}
            onClick={() => setOpen(!open)}
            className="absolute inset-y-0 right-1 my-auto grid size-[1.375rem] cursor-pointer place-items-center rounded-[0.375rem] text-sub transition-colors duration-150 hover:bg-active hover:text-ink max-lg:right-0 max-lg:size-11"
          >
            <Icon
              name="chevron"
              className={`size-3.5 transition-transform duration-200 ${open ? "rotate-90" : ""}`}
            />
          </button>
        )}
      </div>
      {children.length > 0 && (
        <div
          id={`${id}-list`}
          inert={!open}
          className={`grid transition-[grid-template-rows,opacity] duration-[240ms] ease-[cubic-bezier(0.2,0,0,1)] ${open ? "grid-rows-[1fr]" : "grid-rows-[0fr] opacity-0"}`}
        >
          <div className="min-h-0 overflow-hidden">
            <ul className="my-px ml-5 flex flex-col gap-px border-l border-line pl-[0.4375rem]">
              {children.map((child, index) => (
                <li key={child.href}>
                  <DocsLink
                    href={child.href}
                    data-row
                    data-glide
                    data-parent={id}
                    data-open={index === at}
                    aria-current={
                      index === at
                        ? child.href.includes("#")
                          ? "location"
                          : "page"
                        : undefined
                    }
                    className={`${ROW} gap-2 pl-3 pr-2.5`}
                  >
                    <Icon name="arrow" className="size-3.5" />
                    <span className="truncate">{child.title}</span>
                    {child.method && (
                      <span className="ml-auto font-mono text-[0.6875rem] font-normal tracking-[0.01em] opacity-80">
                        {child.method}
                      </span>
                    )}
                  </DocsLink>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </li>
  );
}

/** Up and down move between the rows, right and left open and fold a group. */
function rowKeys(event: KeyboardEvent<HTMLElement>) {
  const row = (event.target as Element).closest<HTMLElement>("[data-row]");
  if (!row || event.metaKey || event.ctrlKey || event.altKey) return;
  const fold = document.getElementById(row.dataset.group ?? "");
  const isOpen = fold?.ariaExpanded === "true";
  const rows = [
    ...event.currentTarget.querySelectorAll<HTMLElement>("[data-row]"),
  ].filter((item) => !item.closest("[inert]"));
  const index = rows.indexOf(row);
  const to = {
    ArrowDown: () => rows[index + 1]?.focus(),
    ArrowUp: () => rows[index - 1]?.focus(),
    ArrowRight: () => (fold && !isOpen ? fold.click() : undefined),
    ArrowLeft() {
      if (fold && isOpen) fold.click();
      else
        event.currentTarget
          .querySelector<HTMLElement>(`[data-group="${row.dataset.parent}"]`)
          ?.focus();
    },
  }[event.key];
  if (!to) return;
  event.preventDefault();
  to();
}

/** The name at the top. It opens a list of the parts of the docs. */
function NameMenu({ logo }: { logo: ReactNode }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    box.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const away = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    addEventListener("pointerdown", away);
    return () => removeEventListener("pointerdown", away);
  }, [open]);
  function keys(event: KeyboardEvent) {
    if (!open) return;
    const items = [
      ...box.current!.querySelectorAll<HTMLElement>("[role=menuitem]"),
    ];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const to = {
      ArrowDown: (at + 1) % items.length,
      ArrowUp: (at - 1 + items.length) % items.length,
      Home: 0,
      End: items.length - 1,
    }[event.key];
    if (to !== undefined) {
      event.preventDefault();
      items[to]?.focus();
    }
    if (event.key === "Escape") {
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    }
    if (event.key === "Tab") setOpen(false);
  }
  const item =
    "flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-[0.5rem] px-2.5 text-left text-name outline-none hover:bg-active focus:bg-active focus:text-ink max-lg:h-11";
  return (
    <div ref={box} onKeyDown={keys} className="relative min-w-0 flex-1">
      <button
        ref={button}
        type="button"
        aria-label="Lux docs"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex h-10 w-full cursor-pointer items-center gap-2 rounded-[0.75rem] px-1.5 text-ink transition-colors duration-150 hover:bg-active aria-expanded:bg-active max-lg:h-11"
      >
        {logo}
        <span className="font-serif text-[1.25rem] leading-none tracking-[-0.02em]">
          Lux
        </span>
        <Icon
          name="down"
          className={`size-3.5 text-sub transition-transform duration-200 ${open ? "rotate-180" : ""}`}
        />
      </button>
      {open && (
        <div
          role="menu"
          aria-label="Lux docs"
          className="absolute left-0 top-[calc(100%+0.375rem)] z-20 w-[14.25rem] rounded-[0.875rem] border border-edge bg-menu p-1.5 shadow-[var(--console-shadow)]"
        >
          <a role="menuitem" tabIndex={-1} href={SITE} className={item}>
            <Icon name="home" className="size-4 text-sub" />
            luxagent.dev
          </a>
          <hr className="mx-1 my-1.5 border-line" />
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className={item}
            onClick={() => {
              setOpen(false);
              openSearch();
            }}
          >
            <Icon name="search" className="size-4 text-sub" />
            Search the docs
          </button>
          {navigation.map(({ title, pages }) => (
            <DocsLink
              key={title}
              role="menuitem"
              tabIndex={-1}
              href={pages[0]!.href}
              className={item}
              onClick={() => setOpen(false)}
            >
              {title}
            </DocsLink>
          ))}
        </div>
      )}
    </div>
  );
}

/** Every page. A column from 1024px, and a drawer below that. */
export function Sidebar({ logo }: { logo: ReactNode }) {
  const path = usePathname();
  const { over, setOver } = useShell();
  const [folded, setFolded] = useState(false);
  const list = useRef<HTMLElement>(null);
  const clicked = useRef<string | undefined>(undefined);
  const open = over === "menu";

  // Keeps the open page in view when the list is longer than the window.
  useEffect(() => {
    const fromList = clicked.current === path;
    clicked.current = undefined;
    const box = list.current!;
    const rows = box.querySelectorAll<HTMLElement>("[data-open=true]");
    const row = rows[rows.length - 1];
    if (!row) return;
    const view = box.getBoundingClientRect();
    const at = row.getBoundingClientRect();
    // Keep the clicked row under the pointer. Other arrivals need to clear
    // the fades at both ends, accounted for by the list’s scroll padding.
    if (fromList && at.bottom > view.top && at.top < view.bottom) return;
    row.scrollIntoView({ block: "nearest" });
  }, [path, folded]);

  return (
    <aside
      aria-label="Docs"
      data-over="menu"
      inert={over === "outline"}
      className={`no-print flex min-h-0 flex-col overflow-hidden border-r border-line bg-side max-lg:fixed max-lg:inset-y-0 max-lg:left-0 max-lg:z-40 max-lg:w-72 max-lg:duration-[240ms] max-lg:ease-[cubic-bezier(0.2,0,0,1)] lg:row-span-2 lg:row-start-1 lg:transition-[width] lg:duration-[260ms] lg:ease-[cubic-bezier(0.3,0,0,1)] ${SIDEBAR_TEXT} ${open ? "max-lg:transition-[translate]" : "max-lg:invisible max-lg:-translate-x-full max-lg:transition-[translate,visibility]"} ${folded ? "lg:w-14" : "lg:w-[15.5rem]"}`}
    >
      <div className="relative z-10 flex h-16 shrink-0 items-center gap-1 px-2">
        <div className={`min-w-0 flex-1 ${folded ? "lg:hidden" : ""}`}>
          <NameMenu logo={logo} />
        </div>
        <button
          type="button"
          aria-label="Collapse sidebar"
          onClick={() => setFolded(true)}
          className={`${ICON_BUTTON} max-lg:hidden ${folded ? "lg:hidden" : ""}`}
        >
          <Icon name="left" className="size-[1.0625rem]" />
        </button>
        <button
          type="button"
          data-close
          aria-label="Close navigation"
          onClick={() => setOver("")}
          className={`${ICON_BUTTON} lg:hidden`}
        >
          <Icon name="close" className="size-[1.0625rem]" />
        </button>
        {folded && (
          <button
            type="button"
            aria-label="Expand sidebar"
            onClick={() => setFolded(false)}
            className="group grid size-10 cursor-pointer place-items-center rounded-[0.75rem] text-nav transition-colors duration-150 hover:bg-active hover:text-ink max-lg:hidden"
          >
            <span className="group-hover:hidden group-focus-visible:hidden">
              {logo}
            </span>
            <Icon
              name="left"
              className="hidden size-[1.0625rem] group-hover:block group-focus-visible:block"
            />
          </button>
        )}
      </div>
      <div className="shrink-0 px-2 pb-2">
        <SearchButton small={folded} />
      </div>
      <nav
        ref={list}
        aria-label="Documentation"
        onKeyDown={rowKeys}
        onClickCapture={(event) => {
          if (!isPlain(event)) return;
          const link = (event.target as Element).closest<HTMLAnchorElement>(
            "a[data-row]",
          );
          clicked.current = link?.pathname;
        }}
        className={`fades min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain scroll-pb-7 scroll-pt-3 px-2 pb-7 pt-3 [scrollbar-width:none] ${folded ? "lg:invisible" : ""}`}
      >
        <Glide className="lg:w-[14.5rem]">
          {navigation.map(({ title, pages }) => (
            <div key={title} className="mb-6 last:mb-0">
              <h2 className={`flex h-7 items-center px-3 ${LABEL}`}>{title}</h2>
              <ul>
                {pages.map((page) => (
                  <Row key={page.href} page={page} />
                ))}
              </ul>
            </div>
          ))}
        </Glide>
      </nav>
      <div
        className={`shrink-0 border-t border-line p-2 ${folded ? "lg:hidden" : ""}`}
      >
        <div className="mb-2 grid grid-cols-3 text-nav md:hidden">
          {[
            ["Blog", `${SITE}/blog`],
            ["GitHub", SOURCE],
            ["Sign in", `${SITE}/sign-in`],
          ].map(([label, href]) => (
            <a
              key={label}
              href={href}
              className="flex h-11 items-center justify-center rounded-[0.5rem] hover:text-ink"
            >
              {label}
            </a>
          ))}
        </div>
        <ThemeChoice />
      </div>
    </aside>
  );
}
