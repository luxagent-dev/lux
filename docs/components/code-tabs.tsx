"use client";

import { useId, useRef, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { CopyButton } from "./copy.tsx";
import { ICON_BUTTON } from "./look.ts";
import { PANE } from "./reading.ts";
import { useShell } from "./shell.tsx";

export function CodeTabs({
  samples,
  className,
}: {
  samples: { language: string; name: string; text: string; lines: ReactNode }[];
  className: string;
}) {
  const { language, setLanguage } = useShell();
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const now =
    samples.find((sample) => sample.language === language) ?? samples[0]!;

  function choose(next: string) {
    // The samples above change height too. This one stays where it is.
    const top = box.current!.getBoundingClientRect().top;
    flushSync(() => setLanguage(next));
    document.getElementById(PANE)!.scrollTop +=
      box.current!.getBoundingClientRect().top - top;
  }
  return (
    <div ref={box} className={className}>
      <div className="flex h-[2.625rem] items-center justify-between border-b border-line px-1.5 max-lg:h-12">
        <div role="tablist" aria-label="Language" className="flex gap-0.5">
          {samples.map((sample, at) => (
            <button
              key={sample.language}
              type="button"
              role="tab"
              id={`${id}-${sample.language}`}
              aria-selected={sample === now}
              aria-controls={`${id}-panel-${sample.language}`}
              tabIndex={sample === now ? 0 : -1}
              onClick={() => choose(sample.language)}
              onKeyDown={(event) => {
                const last = samples.length - 1;
                const to = {
                  ArrowRight: at === last ? 0 : at + 1,
                  ArrowLeft: at ? at - 1 : last,
                  Home: 0,
                  End: last,
                }[event.key];
                if (to === undefined) return;
                event.preventDefault();
                const next = samples[to]!.language;
                choose(next);
                document
                  .getElementById(`${id}-${next}`)
                  ?.focus({ preventScroll: true });
              }}
              className="h-[1.875rem] cursor-pointer rounded-[0.625rem] px-2.5 text-[0.8125rem] text-nav transition-[color,background-color] duration-150 hover:text-ink aria-selected:bg-accent-soft aria-selected:text-accent max-lg:h-10"
            >
              {sample.name}
            </button>
          ))}
        </div>
        <CopyButton
          key={now.language}
          text={now.text}
          label={`Copy ${now.name} code`}
          className={`no-print ${ICON_BUTTON}`}
        />
      </div>
      {samples.map((sample) => (
        <div
          key={sample.language}
          role="tabpanel"
          id={`${id}-panel-${sample.language}`}
          aria-labelledby={`${id}-${sample.language}`}
          hidden={sample !== now}
        >
          {sample.lines}
        </div>
      ))}
    </div>
  );
}
