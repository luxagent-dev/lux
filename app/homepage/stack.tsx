"use client";

import {
  Children,
  useEffect,
  useRef,
  type FocusEvent,
  type ReactNode,
} from "react";

/** Same condition as the stacking rules in globals.css. */
const STACKS = "(min-width: 1024px) and (min-height: 640px)";

/**
 * Cards that stick below the nav while the next one slides over them. The layout is plain
 * `position: sticky` in globals.css; this only notes which cards are covered, so their demos can
 * pause, and brings a covered card back when keyboard focus lands in it.
 *
 * A link to a card points at the mark before it, because a stuck card has no fixed place on the page.
 */
export function Stack({
  ids,
  children,
}: {
  ids: string[];
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = box.current;
    if (!root) return;
    const media = window.matchMedia(STACKS);
    const marks = [...root.querySelectorAll<HTMLElement>("[data-mark]")];
    const cards = [...root.querySelectorAll<HTMLElement>("[data-card]")];
    // a card counts as covered once the next one has climbed above the middle of the window
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const under = cards[marks.indexOf(e.target as HTMLElement) - 1];
          const line = e.rootBounds?.bottom ?? window.innerHeight * 0.45;
          under?.toggleAttribute(
            "data-covered",
            media.matches && e.boundingClientRect.top < line,
          );
        }
      },
      { rootMargin: "0px 0px -55% 0px" },
    );
    const start = () => {
      io.disconnect();
      marks.slice(1).forEach((m) => io.observe(m));
    };
    start();
    media.addEventListener("change", start);
    return () => {
      io.disconnect();
      media.removeEventListener("change", start);
    };
  }, []);

  const onFocus = (e: FocusEvent<HTMLElement>) => {
    const { target } = e;
    if (!target.matches(":focus-visible") || !window.matchMedia(STACKS).matches)
      return;
    const card = target.closest<HTMLElement>("[data-card]");
    const next = card?.nextElementSibling?.nextElementSibling;
    if (!card || !next) return;
    if (
      next.getBoundingClientRect().top <
      target.getBoundingClientRect().bottom + 12
    ) {
      card.previousElementSibling?.scrollIntoView({ block: "start" });
    }
  };

  return (
    <div ref={box} className="stack" onFocus={onFocus}>
      {Children.toArray(children).flatMap((child, i) => [
        <div
          key={`mark-${ids[i]}`}
          id={ids[i]}
          data-mark={i}
          className="stack-mark"
        />,
        <div key={ids[i]} data-card={i} className="stack-card">
          {child}
        </div>,
      ])}
    </div>
  );
}
