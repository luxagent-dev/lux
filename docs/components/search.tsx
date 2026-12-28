"use client";

import { usePathname } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { listed } from "../lib/navigation.ts";
import {
  SECTIONS,
  find,
  marks,
  type IndexedPage,
  type Result,
} from "../lib/search.ts";
import { Icon } from "./icons.tsx";
import { useGo } from "./reading.ts";

const OPEN = "lux-search";
const RECENT = "lux-docs-recent";
export const openSearch = () => dispatchEvent(new Event(OPEN));

let index: Promise<IndexedPage[]> | undefined;
/** The index is one file. A failed download is tried again the next time. */
function load() {
  index ??= fetch("/search.json")
    .then((response) => {
      if (!response.ok) throw new Error(`${response.status}`);
      return response.json() as Promise<IndexedPage[]>;
    })
    .catch((error: unknown) => {
      index = undefined;
      throw error;
    });
  return index;
}

/** ⌘ on Apple's systems, Ctrl elsewhere. */
function useCommandKey() {
  const [name, setName] = useState("⌘K");
  useEffect(() => {
    if (!/Mac|iPhone|iPad/.test(navigator.userAgent)) setName("Ctrl K");
  }, []);
  return name;
}

const KEY =
  "rounded-[0.4375rem] border border-edge px-1.5 font-ui text-[0.75rem] font-medium leading-[1.125rem] text-sub";

/** The search field in the sidebar. A folded sidebar has only its icon. */
export function SearchButton({ small }: { small: boolean }) {
  const command = useCommandKey();
  return (
    <button
      type="button"
      aria-label="Search the docs"
      aria-keyshortcuts="Meta+K Control+K /"
      onClick={openSearch}
      onPointerEnter={() => void load().catch(() => {})}
      className={`flex h-9 w-full cursor-pointer items-center gap-2 overflow-hidden rounded-[0.625rem] border border-edge bg-main px-2.5 text-sub transition-colors duration-150 hover:border-sub hover:text-ink max-lg:h-11 ${small ? "lg:w-10 lg:px-[0.6875rem]" : ""}`}
    >
      <Icon name="search" />
      <span className={`contents ${small ? "lg:hidden" : ""}`}>
        Search
        <kbd className={`ml-auto ${KEY}`}>{command}</kbd>
      </span>
    </button>
  );
}

/** What people see before they type: where they were, then the first pages. */
function start(pages: IndexedPage[], recent: string[]): Result[] {
  const as = (url: string, group?: string): Result[] => {
    const page = pages.find((item) => item.url === url);
    if (!page) return [];
    const { title, detail } = page;
    return [{ url, title, detail, group: group ?? page.group, part: false }];
  };
  const seen = recent.slice(0, 3);
  const first = [
    "/",
    "/quickstart",
    "/payment",
    "/runs",
    "/coding-agents",
    "/api",
  ];
  return [
    ...seen.flatMap((url) => as(url, "Recent")),
    ...first.filter((url) => !seen.includes(url)).flatMap((url) => as(url)),
  ].slice(0, 8);
}

function Marked({
  text,
  query,
  look,
}: {
  text: string;
  query: string;
  look: string;
}) {
  return marks(text, query).map((piece, at) =>
    piece.hit ? (
      <mark key={at} className={`bg-transparent ${look}`}>
        {piece.text}
      </mark>
    ) : (
      piece.text
    ),
  );
}

/** Search over every page, in the browser. */
export function Search() {
  const go = useGo();
  const path = usePathname();
  const command = useCommandKey();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const mouse = useRef({ x: -1, y: -1 });
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState(0);
  const [pages, setPages] = useState<IndexedPage[]>();
  const [failed, setFailed] = useState(false);
  const [recent, setRecent] = useState<string[]>([]);
  /** Enter came before the index did. */
  const [waiting, setWaiting] = useState(false);

  // Remembers the last pages, for the list before anyone types.
  useEffect(() => {
    if (!listed.some(({ href }) => href === path)) return;
    try {
      const old = JSON.parse(localStorage.getItem(RECENT) ?? "[]") as string[];
      const next = [path, ...old.filter((url) => url !== path)].slice(0, 5);
      localStorage.setItem(RECENT, JSON.stringify(next));
      setRecent(next.slice(1));
    } catch {
      // Without storage there are no recent pages.
    }
  }, [path]);

  useEffect(() => {
    // Early, so the first search has nothing to wait for.
    const early = setTimeout(() => void load().catch(() => {}), 1500);
    const show = () => {
      if (dialog.current!.open) return;
      // The field has to be there when the window opens, to take the focus.
      flushSync(() => {
        setQuery("");
        setChosen(0);
        setWaiting(false);
        setFailed(false);
        setOpen(true);
      });
      dialog.current!.showModal();
      input.current!.focus();
      load().then(setPages, () => setFailed(true));
    };
    const key = (event: KeyboardEvent) => {
      const typing = (event.target as Element).closest?.(
        "input, textarea, select, [contenteditable]",
      );
      const slash =
        event.key === "/" &&
        !typing &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey;
      const command =
        event.key.toLowerCase() === "k" &&
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey;
      if (!slash && !command) return;
      event.preventDefault();
      if (command && dialog.current!.open) dialog.current!.close();
      else show();
    };
    addEventListener(OPEN, show);
    addEventListener("keydown", key);
    return () => {
      clearTimeout(early);
      removeEventListener(OPEN, show);
      removeEventListener("keydown", key);
    };
  }, []);

  const results = !pages
    ? []
    : query.trim()
      ? find(pages, query)
      : start(pages, recent);
  const at = Math.min(chosen, results.length - 1);

  function pick(url: string) {
    dialog.current!.close();
    go(url);
  }
  const change = (words: string) => {
    setQuery(words);
    setChosen(0);
    setWaiting(false);
  };
  useEffect(() => {
    if (!waiting || !pages) return;
    setWaiting(false);
    if (results[0]) pick(results[0].url);
  });

  return (
    <dialog
      ref={dialog}
      aria-label="Search the docs"
      onClose={(event) => {
        // The event comes late. By then the window may be open again.
        if (!event.currentTarget.open) setOpen(false);
      }}
      onCancel={(event) => {
        // Escape clears the words first, and closes the second time.
        if (!query) return;
        event.preventDefault();
        change("");
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) event.currentTarget.close();
      }}
      className="search mx-auto mb-auto mt-24 w-[min(37.5rem,calc(100vw-1.5rem))] overflow-hidden rounded-[1.25rem] border border-edge bg-menu p-0 text-text shadow-[var(--console-shadow)] max-sm:mt-3"
    >
      {open && (
        <>
          <div className="flex h-14 items-center gap-2 bg-active pl-4 pr-3">
            <Icon name="search" className="size-[1.0625rem] text-nav" />
            <input
              ref={input}
              type="text"
              role="combobox"
              aria-label="Search the docs"
              aria-expanded={results.length > 0}
              aria-controls={listId}
              aria-activedescendant={
                results.length ? `${listId}-${at}` : undefined
              }
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              enterKeyHint="go"
              placeholder="Search pages, endpoints and sections"
              value={query}
              onChange={(event) => change(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Escape") {
                  event.preventDefault();
                  if (query) change("");
                  else dialog.current!.close();
                }
                if (event.key === "Enter") {
                  event.preventDefault();
                  if (results[at]) pick(results[at].url);
                  else if (!pages && query.trim()) setWaiting(true);
                }
                const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];
                if (!move || !results.length) return;
                event.preventDefault();
                const next = (at + move + results.length) % results.length;
                setChosen(next);
                document
                  .getElementById(`${listId}-${next}`)
                  ?.scrollIntoView({ block: "nearest" });
              }}
              className="h-full min-w-0 flex-1 bg-transparent text-[1rem] text-ink outline-none! placeholder:text-sub sm:text-[0.9375rem]"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  change("");
                  input.current!.focus();
                }}
                className="h-8 cursor-pointer rounded-[0.5rem] px-2 text-[0.8125rem] text-nav hover:bg-active hover:text-ink max-lg:h-11"
              >
                Clear
              </button>
            )}
            <button
              type="button"
              aria-label="Close search"
              onClick={() => dialog.current!.close()}
              className="h-8 cursor-pointer rounded-[0.5rem] px-2 text-[0.8125rem] font-medium text-nav hover:bg-active hover:text-ink max-lg:h-11"
            >
              Esc
            </button>
            <kbd className={`${KEY} max-sm:hidden`}>{command}</kbd>
          </div>
          <div
            id={listId}
            role="listbox"
            aria-label="Results"
            className="max-h-[min(31rem,calc(100dvh-10rem))] overflow-y-auto overscroll-contain p-2 empty:hidden"
          >
            {results.map((result, place) => {
              const { url, title, detail, group, part } = result;
              return (
                <div key={`${group}${url}`}>
                  {group !== results[place - 1]?.group && (
                    <div className="flex h-8 items-center px-2.5 pt-1 text-[0.8125rem] font-medium text-sub">
                      {group}
                    </div>
                  )}
                  <div
                    id={`${listId}-${place}`}
                    role="option"
                    aria-selected={place === at}
                    onPointerMove={({ clientX: x, clientY: y }) => {
                      // A list that scrolls under a still mouse chooses nothing.
                      if (x === mouse.current.x && y === mouse.current.y)
                        return;
                      mouse.current = { x, y };
                      if (place !== at) setChosen(place);
                    }}
                    onClick={() => pick(url)}
                    className="group flex h-[2.375rem] cursor-pointer items-center gap-2.5 rounded-[0.625rem] px-2.5 aria-selected:bg-accent-soft max-lg:h-11"
                  >
                    <Icon
                      name={part && group === SECTIONS ? "hash" : "page"}
                      className="size-4 text-sub group-aria-selected:text-accent"
                    />
                    <span className="max-w-[70%] shrink-0 truncate text-[0.875rem] text-ink">
                      <Marked text={title} query={query} look="text-accent" />
                    </span>
                    <span className="truncate text-[0.8125rem] text-sub">
                      <Marked text={detail} query={query} look="text-name" />
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
          {!results.length && (query.trim() || failed) && (
            <div className="flex flex-col items-center px-6 pb-9 pt-7 text-center">
              <Icon name="search" className="size-5 text-sub" />
              <p className="mt-3 max-w-full text-[0.9375rem] font-medium text-ink [overflow-wrap:anywhere]">
                {failed
                  ? "Search didn’t load"
                  : pages
                    ? `No results for “${query.trim()}”`
                    : "Loading search"}
              </p>
              <p className="mt-1 text-[0.8125rem] text-nav">
                {failed
                  ? "Check your connection, then close this and open it again."
                  : pages
                    ? "Try a different word or clear the search."
                    : "This takes a moment the first time."}
              </p>
            </div>
          )}
          <p role="status" className="sr-only">
            {query.trim() && pages
              ? results.length
                ? `${results.length} results`
                : "No results"
              : ""}
          </p>
        </>
      )}
    </dialog>
  );
}
