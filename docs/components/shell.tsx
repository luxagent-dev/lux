"use client";

import { usePathname } from "next/navigation";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { API_GROUP, navigation, placeOf } from "../lib/navigation.ts";
import { SITE, SOURCE } from "../lib/site.ts";
import { GithubMark, Icon } from "./icons.tsx";
import { DocsLink } from "./link.tsx";
import { ICON_BUTTON } from "./look.ts";
import { GONE, PANE, jump, letGo } from "./reading.ts";
import { Search } from "./search.tsx";
import { Sidebar } from "./sidebar.tsx";

type Over = "" | "menu" | "outline";
const Shell = createContext<{
  /** What lies over the page on a small screen. */
  over: Over;
  setOver: (over: Over) => void;
  /** Whether the outline column shows on a wide screen. */
  outline: boolean;
  setOutline: (on: boolean) => void;
  /** The language of every code sample with tabs. */
  language: string;
  setLanguage: (language: string) => void;
}>(null!);
export const useShell = () => useContext(Shell);

/** From here on the outline has its own column. */
const WIDE = "(min-width: 1280px)";

// Where the reader was on each page, for the browser's back button.
const places = new Map<string, number>();
let back = false;

/** The page itself. It scrolls alone, between the sidebar and the outline. */
export function Pane({ children }: { children: ReactNode }) {
  const path = usePathname();
  const { over } = useShell();
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    const id = decodeURIComponent(location.hash.slice(1));
    const place = back ? places.get(path) : undefined;
    back = false;
    letGo();
    if (place !== undefined) box.current!.scrollTop = place;
    else if (id) jump(id, false);
    else box.current!.scrollTop = 0;
  }, [path]);
  return (
    <main
      ref={box}
      id={PANE}
      inert={over !== ""}
      onScroll={(event) => places.set(path, event.currentTarget.scrollTop)}
      onWheel={letGo}
      onTouchMove={letGo}
      onKeyDown={letGo}
      onPointerDown={letGo}
      className="relative min-w-0 overflow-y-auto overscroll-contain outline-none lg:col-start-2 lg:row-start-2 print:overflow-visible"
    >
      {children}
    </main>
  );
}

/** The top bar: the two halves of the docs, and the way to the rest of Lux. */
function Bar() {
  const path = usePathname();
  const { over, setOver, outline, setOutline } = useShell();
  const group = (() => {
    try {
      return placeOf(path).group;
    } catch {
      return "";
    }
  })();
  const api = group === API_GROUP;
  const first = navigation.find(({ title }) => title === API_GROUP)!.pages[0]!;
  const quiet =
    "flex h-8 items-center rounded-[0.5rem] px-2.5 text-nav transition-colors duration-150 hover:text-ink max-lg:h-11";
  return (
    <header
      inert={over !== ""}
      className="no-print flex min-w-0 items-center gap-1 border-b border-line px-1 text-[0.875rem] lg:col-start-2 lg:row-start-1 lg:pl-4 lg:pr-3"
    >
      <button
        type="button"
        id="open-menu"
        aria-label="Open navigation"
        aria-expanded={over === "menu"}
        onClick={() => setOver("menu")}
        className={`${ICON_BUTTON} lg:hidden`}
      >
        <Icon name="menu" className="size-[1.125rem]" />
      </button>
      <nav aria-label="Docs areas" className="flex gap-0.5">
        {[
          { title: "Docs", href: "/", open: !!group && !api },
          { title: API_GROUP, href: first.href, open: api },
        ].map(({ title, href, open }) => (
          <DocsLink
            key={title}
            href={href}
            aria-current={open ? "page" : undefined}
            className="flex h-8 items-center whitespace-nowrap rounded-[0.5rem] px-2.5 text-nav transition-colors duration-150 hover:text-ink aria-[current=page]:bg-active aria-[current=page]:font-medium aria-[current=page]:text-ink max-lg:h-11"
          >
            {title}
          </DocsLink>
        ))}
      </nav>
      <div className="ml-auto flex items-center gap-0.5">
        <a href={`${SITE}/blog`} className={`${quiet} max-md:hidden`}>
          Blog
        </a>
        <a
          href={SOURCE}
          target="_blank"
          rel="noopener"
          aria-label="Lux on GitHub"
          className={`${ICON_BUTTON} max-md:hidden`}
        >
          <GithubMark />
        </a>
        <a href={`${SITE}/sign-in`} className={`${quiet} max-md:hidden`}>
          Sign in
        </a>
        <a
          href={`${SITE}/sign-up`}
          className="mx-1.5 flex h-8 items-center whitespace-nowrap rounded-[0.5rem] bg-strong px-3 font-medium text-strong-ink transition-[background-color,scale] duration-150 hover:bg-strong-hover active:scale-[0.97] max-lg:h-10 max-[374px]:hidden"
        >
          Get started
        </a>
        <button
          type="button"
          aria-label={outline ? "Hide on this page" : "Show on this page"}
          aria-pressed={outline}
          onClick={() => setOutline(!outline)}
          className={`${ICON_BUTTON} max-xl:hidden`}
        >
          <Icon name="right" className="size-[1.0625rem]" />
        </button>
        <button
          type="button"
          id="open-outline"
          aria-label="On this page"
          aria-expanded={over === "outline"}
          onClick={() => setOver("outline")}
          className={`${ICON_BUTTON} xl:hidden`}
        >
          <Icon name="right" className="size-[1.0625rem]" />
        </button>
      </div>
    </header>
  );
}

/** The whole window: sidebar, top bar, page and outline. */
export function Frame({
  logo,
  children,
}: {
  logo: ReactNode;
  children: ReactNode;
}) {
  const path = usePathname();
  const [over, show] = useState<Over>("");
  const [outline, setOutline] = useState(true);
  const [language, setLanguage] = useState("bash");
  const state = useMemo(
    () => ({
      over,
      setOver: show,
      outline,
      setOutline,
      language,
      setLanguage,
    }),
    [over, outline, language],
  );

  const here = useRef(path);
  useEffect(() => {
    here.current = path;
    show("");
  }, [path]);
  useEffect(() => {
    if (!over) return;
    const opener = document.getElementById(`open-${over}`);
    document
      .querySelector<HTMLElement>(`[data-over="${over}"] [data-close]`)
      ?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") show("");
    };
    const wide = matchMedia(over === "menu" ? "(min-width: 1024px)" : WIDE);
    const shut = () => show("");
    addEventListener("keydown", key);
    wide.addEventListener("change", shut);
    return () => {
      removeEventListener("keydown", key);
      wide.removeEventListener("change", shut);
      // The bar is still inert until this render is done.
      setTimeout(() => opener?.focus({ preventScroll: true }));
    };
  }, [over]);
  useEffect(() => {
    const pop = () => {
      if (location.pathname !== here.current) {
        back = true;
        return;
      }
      const id = decodeURIComponent(location.hash.slice(1));
      if (id) jump(id);
      else document.getElementById(PANE)!.scrollTo({ top: 0 });
    };
    // Nothing has the focus, so these keys scroll the page.
    const key = (event: KeyboardEvent) => {
      if (
        document.activeElement !== document.body ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      )
        return;
      const pane = document.getElementById(PANE)!;
      const step = pane.clientHeight * 0.9;
      const by = {
        ArrowDown: 56,
        ArrowUp: -56,
        PageDown: step,
        PageUp: -step,
        " ": event.shiftKey ? -step : step,
        Home: -pane.scrollHeight,
        End: pane.scrollHeight,
      }[event.key];
      if (!by) return;
      event.preventDefault();
      letGo();
      pane.scrollBy({ top: by, behavior: "smooth" });
    };
    const gone = () => show("");
    addEventListener(GONE, gone);
    addEventListener("popstate", pop);
    addEventListener("keydown", key);
    return () => {
      removeEventListener(GONE, gone);
      removeEventListener("popstate", pop);
      removeEventListener("keydown", key);
    };
  }, []);

  return (
    <Shell value={state}>
      <a
        href="#content"
        className="fixed -top-24 left-4 z-60 rounded-[0.5rem] bg-strong px-4 py-3 font-medium text-strong-ink focus:top-2"
      >
        Skip to content
      </a>
      <div className="grid h-dvh grid-cols-[minmax(0,1fr)] grid-rows-[3.5rem_minmax(0,1fr)] overflow-hidden bg-main lg:grid-cols-[auto_minmax(0,1fr)_auto] lg:grid-rows-[3.25rem_minmax(0,1fr)] print:block print:h-auto print:overflow-visible">
        <Sidebar logo={logo} />
        <Bar />
        {children}
        <div
          aria-hidden="true"
          onClick={() => show("")}
          className={`no-print fixed inset-0 z-30 bg-shade transition-opacity duration-200 xl:hidden ${over ? "" : "pointer-events-none opacity-0"}`}
        />
      </div>
      <Search />
    </Shell>
  );
}
