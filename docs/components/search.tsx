"use client";

import { useStaticSearch } from "fumadocs-core/search/client/orama-static";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { Icon } from "./icons.tsx";

const OPEN = "lux-search";
const plain = (text: string) => text.replace(/[`*]/g, "");

/** The search field in the sidebar, or only its icon in the bar of a phone. */
export function SearchButton({ compact = false }: { compact?: boolean }) {
  return (
    <button
      type="button"
      aria-label="Search the docs"
      aria-keyshortcuts="Meta+K Control+K /"
      onClick={() => dispatchEvent(new Event(OPEN))}
      className={
        compact
          ? "grid size-11 cursor-pointer place-items-center rounded-[0.5rem] text-nav hover:text-ink lg:hidden"
          : "flex h-9 w-full cursor-pointer items-center gap-2 rounded-[0.5rem] border border-edge px-2.5 font-ui text-[max(0.9375rem,13px)] text-sub transition-colors duration-100 hover:text-ink"
      }
    >
      <Icon
        name="search"
        className={compact ? "size-[1.25rem]" : "size-[1.0625rem]"}
      />
      {!compact && (
        <>
          Search
          <kbd className="ml-auto font-ui text-[max(0.8125rem,12px)]">/</kbd>
        </>
      )}
    </button>
  );
}

/**
 * Search over the whole docs, in the browser. The index is a file that loads the
 * first time someone types. Arrow keys choose a result and Enter opens it.
 */
export function Search() {
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const listId = useId();
  const [chosen, setChosen] = useState(0);
  const { search, onSearchChange, data, error, isLoading } = useStaticSearch({
    from: "/search.json",
  });
  const query = search.trim();

  useEffect(() => {
    const open = () => {
      if (dialog.current?.open) return;
      dialog.current?.showModal();
      dialog.current?.querySelector("input")?.select();
    };
    const key = (event: KeyboardEvent) => {
      const typing = (event.target as Element).closest?.(
        "input, textarea, select, [contenteditable]",
      );
      const slash =
        event.key === "/" && !typing && !event.metaKey && !event.ctrlKey;
      const command =
        event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey);
      if (!slash && !command) return;
      event.preventDefault();
      open();
    };
    addEventListener(OPEN, open);
    addEventListener("keydown", key);
    return () => {
      removeEventListener(OPEN, open);
      removeEventListener("keydown", key);
    };
  }, []);
  useEffect(() => setChosen(0), [data]);

  // Each result names its page once, then the parts of it that match.
  const results = (data?.items ?? [])
    .flatMap((item) => ("rows" in item ? item.rows : [item]))
    .slice(0, 24);
  const at = Math.min(chosen, results.length - 1);

  function go(url: string) {
    dialog.current?.close();
    router.push(url);
  }

  return (
    <dialog
      ref={dialog}
      aria-label="Search the docs"
      onClick={(event) => {
        if (event.target === event.currentTarget) event.currentTarget.close();
      }}
      className="mx-auto mb-auto mt-[12vh] max-h-[70vh] w-[min(40rem,calc(100vw-2rem))] overflow-hidden rounded-[0.75rem] border border-edge bg-menu font-ui text-text shadow-[var(--console-shadow)] max-sm:mt-3"
    >
      <div className="flex max-h-[70vh] flex-col">
        <div className="flex items-center gap-2.5 border-b border-line px-4 text-sub focus-within:border-focus">
          <Icon name="search" />
          <input
            type="text"
            role="combobox"
            aria-label="Search the docs"
            aria-expanded={results.length > 0}
            aria-controls={listId}
            aria-activedescendant={
              results.length ? `${listId}-${at}` : undefined
            }
            autoComplete="off"
            spellCheck={false}
            placeholder="Search"
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            onKeyDown={(event) => {
              const move =
                event.key === "ArrowDown"
                  ? 1
                  : event.key === "ArrowUp"
                    ? -1
                    : 0;
              if (move && results.length) {
                event.preventDefault();
                const next = (at + move + results.length) % results.length;
                setChosen(next);
                document
                  .getElementById(`${listId}-${next}`)
                  ?.scrollIntoView({ block: "nearest" });
              }
              if (event.key === "Enter" && results[at]) go(results[at].url);
            }}
            className="h-12 min-w-0 flex-1 bg-transparent text-[16px] text-ink outline-none! placeholder:text-sub"
          />
          <button
            type="button"
            onClick={() => dialog.current?.close()}
            className="-mr-2 h-10 cursor-pointer rounded-[0.4375rem] px-2 text-[max(0.8125rem,12px)] text-sub hover:text-ink"
          >
            Close
          </button>
        </div>
        <ul
          id={listId}
          role="listbox"
          aria-label="Results"
          className="overflow-y-auto overscroll-contain"
        >
          {query &&
            results.map((result, index) => (
              <li
                key={`${result.id}-${index}`}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={index === at}
                onPointerMove={() => index !== at && setChosen(index)}
                onClick={() => go(result.url)}
                className={`mx-1.5 cursor-pointer rounded-[0.375rem] px-2.5 py-2 text-[max(0.9375rem,13px)] leading-[1.45] first:mt-1.5 last:mb-1.5 aria-selected:bg-active ${
                  result.type === "page"
                    ? "font-medium text-ink"
                    : result.type === "heading"
                      ? "pl-6 text-name"
                      : "pl-6 text-sub"
                }`}
              >
                <span className="line-clamp-2">{plain(result.content)}</span>
              </li>
            ))}
        </ul>
        <p
          role="status"
          className={
            query && !results.length
              ? "px-4 py-5 text-[max(0.9375rem,13px)] text-sub"
              : "sr-only"
          }
        >
          {!query
            ? ""
            : error
              ? "Search didn’t load. Check your connection and try again."
              : results.length
                ? `${results.length} results`
                : isLoading || data?.query !== search
                  ? "Searching"
                  : `Nothing about “${query}”.`}
        </p>
      </div>
    </dialog>
  );
}
