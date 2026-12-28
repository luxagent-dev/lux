"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { CopyButton } from "./copy.tsx";
import { Glide } from "./glide.tsx";
import { Icon } from "./icons.tsx";
import { LABEL, TOOL } from "./look.ts";
import {
  PANE,
  follow,
  isPlain,
  letGo,
  useActiveHeading,
  useGo,
} from "./reading.ts";
import { useShell } from "./shell.tsx";

type Heading = { id: string; title: string; depth: number };
const LEAST = 240;
const MOST = 380;
const fit = (width: number) => Math.min(MOST, Math.max(LEAST, width));

/** The headings of the page and what to do with it, right of the text. */
export function Rail({
  headings,
  markdown,
  edit,
}: {
  headings: Heading[];
  markdown: string;
  edit: string;
}) {
  const { over, setOver, outline } = useShell();
  const heading = useActiveHeading();
  const go = useGo();
  const [width, setWidth] = useState(272);
  const [moving, setMoving] = useState(false);
  const start = useRef({ x: 0, width: 0 });
  const open = over === "outline";
  // The text keeps its width while the column closes.
  const sizes: CSSProperties & Record<`--${string}`, string> = {
    "--inner": `${width}px`,
    "--rail": outline ? `${width}px` : "0px",
  };

  useEffect(() => {
    const pane = document.getElementById(PANE)!;
    const ids = headings.map(({ id }) => id);
    let frame = 0;
    const look = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => follow(ids));
    };
    look();
    pane.addEventListener("scroll", look, { passive: true });
    addEventListener("resize", look);
    return () => {
      cancelAnimationFrame(frame);
      pane.removeEventListener("scroll", look);
      removeEventListener("resize", look);
    };
  }, [headings]);

  return (
    <aside
      aria-label="On this page"
      data-over="outline"
      inert={over === "menu"}
      style={sizes}
      className={`no-print relative flex min-h-0 flex-col overflow-hidden bg-main text-[0.875rem] max-xl:fixed max-xl:bottom-0 max-xl:right-0 max-xl:z-40 max-xl:duration-[260ms] max-xl:ease-[cubic-bezier(0.2,0,0,1)] max-sm:inset-x-0 max-sm:top-[4.25rem] max-sm:rounded-t-[1.25rem] sm:max-xl:top-0 sm:max-xl:w-80 sm:max-xl:border-l sm:max-xl:border-line xl:col-start-3 xl:row-span-2 xl:row-start-1 xl:w-[var(--rail)] ${moving ? "" : "xl:transition-[width,visibility] xl:duration-[240ms] xl:ease-[cubic-bezier(0.2,0,0,1)]"} ${outline ? "" : "xl:invisible"} ${open ? "max-xl:transition-[translate]" : "max-xl:transition-[translate,visibility] max-sm:translate-y-full max-xl:invisible sm:max-xl:translate-x-full"}`}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Width of on this page"
        aria-valuemin={LEAST}
        aria-valuemax={MOST}
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          event.preventDefault();
          start.current = { x: event.clientX, width };
          setMoving(true);
        }}
        onPointerMove={(event) => {
          if (moving)
            setWidth(
              fit(start.current.width + start.current.x - event.clientX),
            );
        }}
        onPointerUp={() => setMoving(false)}
        onPointerCancel={() => setMoving(false)}
        onDoubleClick={() => setWidth(272)}
        onKeyDown={(event) => {
          const by = { ArrowLeft: 16, ArrowRight: -16 }[event.key];
          if (!by) return;
          event.preventDefault();
          setWidth(fit(width + by));
        }}
        className="absolute inset-y-0 left-0 z-10 w-[0.4375rem] cursor-col-resize touch-none border-l border-line outline-offset-[-2px] transition-colors duration-150 hover:border-accent max-xl:hidden"
      />
      <button
        type="button"
        data-close
        onClick={() => setOver("")}
        className="flex h-[3.25rem] shrink-0 cursor-pointer items-center gap-2.5 border-b border-line px-6 text-nav hover:text-ink xl:hidden"
      >
        <Icon name="back" />
        Back
      </button>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-8 pt-6 xl:w-[var(--inner)]">
        {headings.length > 0 && (
          <Glide className="mb-6 border-b border-line pb-6">
            <nav aria-label="On this page">
              <h2 className={`mb-1.5 px-2 leading-5 ${LABEL}`}>On this page</h2>
              <ul className="flex flex-col gap-0.5">
                {headings.map(({ id, title, depth }) => (
                  <li key={id}>
                    <a
                      href={`#${id}`}
                      data-glide
                      aria-current={id === heading ? "location" : undefined}
                      onClick={(event) => {
                        if (!isPlain(event)) return;
                        event.preventDefault();
                        letGo();
                        go(`#${id}`);
                      }}
                      className={`flex min-h-7 items-center rounded-[0.5rem] py-1 pr-2 leading-[1.125rem] text-sub transition-colors duration-150 hover:text-ink aria-[current=location]:bg-active aria-[current=location]:text-ink max-xl:min-h-11 ${depth > 2 ? "pl-5" : "pl-2"}`}
                    >
                      {title}
                    </a>
                  </li>
                ))}
              </ul>
            </nav>
          </Glide>
        )}
        <CopyButton
          from={markdown}
          label="Copy page as Markdown"
          done="Copied as Markdown"
          className={TOOL}
        >
          Copy page as Markdown
        </CopyButton>
        <a href={edit} target="_blank" rel="noopener" className={TOOL}>
          <Icon name="edit" />
          Edit on GitHub
        </a>
      </div>
    </aside>
  );
}
