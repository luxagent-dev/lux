"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { SeverityMark } from "../../web/severity-mark.tsx";
import { levelOf } from "./severity-level.ts";
import { ActionLink } from "./action-link.tsx";
import { DiffLines } from "./console-diff.tsx";
import { Excerpt } from "./console-finding.tsx";
import { Counts } from "./console-parts.tsx";
import { diffs } from "./content/fixes.ts";
import { story, walkthrough, type WalkPanel } from "./content/story.ts";
import { Icon, type IconName } from "./icons.tsx";
import { useOnScreen, useReducedMotion } from "./motion.tsx";

const { steps, review } = walkthrough;
const LAST = steps.length - 1;
/** Without motion or scripts, the step that shows the bug is the one to see. */
const FAILS = steps.findIndex((s) => s.fails);
/** How long a step stays while the walkthrough plays, in ms. */
const STAY = 3200;

const row =
  "flex items-baseline justify-between gap-4 border-t border-white/[0.05] py-3 leading-6";

function Title({ children, note }: { children: ReactNode; note?: ReactNode }) {
  return (
    <div className="mb-3 flex items-baseline justify-between gap-4">
      <h4 className="font-sans text-[1.125rem] font-[650] leading-6 text-ink">
        {children}
      </h4>
      {note && <span className="shrink-0 text-[#a4a4a2]">{note}</span>}
    </div>
  );
}

/** What Lux has at one step. */
function Panel({ panel }: { panel: WalkPanel }) {
  switch (panel.kind) {
    case "facts":
      return (
        <>
          <Title>{story.project}</Title>
          <dl>
            {panel.rows.map(({ name, value }) => (
              <div
                key={name}
                className="grid gap-x-4 border-t border-white/[0.05] py-3 leading-6 sm:grid-cols-[7rem_minmax(0,1fr)]"
              >
                <dt className="text-[#a4a4a2]">{name}</dt>
                <dd className="font-medium text-[#ededeb]">{value}</dd>
              </div>
            ))}
          </dl>
        </>
      );
    case "code":
      return <Excerpt code={story.code!} />;
    case "test":
      return (
        <dl>
          {panel.rows.map(({ text, result, bad }) => (
            <div key={text} className={row}>
              <dt className="text-[#c4c4c2]">{text}</dt>
              <dd
                className={`text-right font-medium tabular-nums ${bad ? "text-danger" : "text-[#ededeb]"}`}
              >
                {result}
              </dd>
            </div>
          ))}
          <div className="flex items-center gap-2 border-t border-white/[0.05] pt-4 font-medium text-danger">
            <Icon name="close" className="size-[1.0625rem]" stroke={2.2} />
            {panel.end}
          </div>
        </dl>
      );
    case "report":
      return (
        <>
          <Title note={<SeverityMark level={levelOf(story.severity)} />}>
            {story.title}
          </Title>
          <p className="leading-6 text-[#c4c4c2]">{story.impact}</p>
          <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-4 max-[359px]:grid-cols-1">
            {["Expected", "Happened"].map((name, i) => (
              <div key={name}>
                <dt className="text-[#a4a4a2]">{name}</dt>
                <dd
                  className={`serif mt-1 text-[2.25rem] leading-[1.1] sm:text-[3rem] ${i ? "text-danger" : "text-[#a4a4a2]"}`}
                >
                  {story.versus[i]}
                </dd>
              </div>
            ))}
          </dl>
        </>
      );
    case "diff": {
      const file = story.fix!.files.find((f) => f.path === panel.path)!;
      const lines = diffs[story.id]!.find((d) => d.path === panel.path)!.lines;
      return (
        <figure className="overflow-hidden rounded-[0.625rem] border border-white/[0.1] bg-card">
          <figcaption className="flex justify-between gap-3 border-b border-white/[0.05] px-3 py-[0.4375rem] text-[#a4a4a2]">
            {panel.path}
            <Counts add={file.add} del={file.del} />
          </figcaption>
          <DiffLines
            lines={lines.slice(0, panel.lines)}
            className="py-2 text-[max(0.8125rem,12px)]"
            line="px-3"
          />
        </figure>
      );
    }
    case "checks":
      return (
        <>
          <Title note={`Draft pull request ${story.fix!.pr}`}>
            {story.fix!.title}
          </Title>
          <ul>
            {story.fix!.checks.map(({ text, was, now }) => (
              <li
                key={text}
                className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 border-t border-white/[0.05] py-3 leading-6"
              >
                <span className="text-[#c4c4c2]">{text}</span>
                <span className="text-[#a4a4a2]">
                  {was && <span className="sr-only">Before: </span>}
                  {was}
                </span>
                <span className="flex min-w-[5rem] items-center justify-end gap-2 font-medium text-[#ededeb]">
                  <span className="sr-only">With the fix: </span>
                  {now}
                  <Icon
                    name="check"
                    className="size-4 shrink-0 text-success"
                    stroke={2.2}
                  />
                </span>
              </li>
            ))}
          </ul>
        </>
      );
  }
}

function Step({
  icon,
  label,
  disabled,
  onClick,
}: {
  icon: IconName;
  label: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      data-tip={label}
      aria-disabled={disabled}
      onClick={() => !disabled && onClick()}
      className="relative flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-[0.5rem] border border-white/[0.1] bg-white/[0.04] text-[#ededeb] transition-colors duration-200 hover:border-white/[0.22] hover:text-white aria-disabled:cursor-default aria-disabled:border-white/[0.05] aria-disabled:text-[#858585]"
    >
      <Icon name={icon} className="size-[1.0625rem]" />
    </button>
  );
}

/** One bug, step by step. It plays once when it comes into view; after that it is the visitor's. */
export function WalkthroughPlayer() {
  const reduced = useReducedMotion();
  const box = useRef<HTMLDivElement>(null);
  const onScreen = useOnScreen(box, 0.35);
  const [at, setAt] = useState(FAILS);
  const [playing, setPlaying] = useState(false);
  const started = useRef(false);

  // It is swapped in below the screen: go back to the start, then play once when it comes into view.
  useEffect(() => {
    if (reduced || started.current) return;
    const frame = requestAnimationFrame(() => {
      // A visitor may have chosen a step since this frame was scheduled.
      if (started.current) return;
      setAt(0);
      if (onScreen) {
        started.current = true;
        setPlaying(true);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [reduced, onScreen]);

  const moving = playing && !reduced && at < LAST;
  useEffect(() => {
    if (!moving || !onScreen) return;
    const timer = window.setTimeout(() => setAt((n) => n + 1), STAY);
    return () => clearTimeout(timer);
  }, [moving, onScreen, at]);

  const take = (next: number, play = false) => {
    started.current = true;
    setAt(next);
    setPlaying(play);
  };

  return (
    <div
      ref={box}
      className="grid grid-cols-[minmax(0,1fr)] overflow-hidden rounded-[1.25rem] border border-line-strong bg-card font-ui text-[max(0.9375rem,13px)] lg:grid-cols-[minmax(0,1fr)_25.5rem]"
    >
      <div className="flex min-w-0 flex-col">
        {/* every panel shares one cell, so the tallest sets the height and nothing below it moves */}
        <div className="grid flex-1 grid-cols-[minmax(0,1fr)] items-start p-4 sm:p-8 lg:items-center lg:p-10">
          {steps.map((s, i) => (
            <div
              key={s.text}
              data-panel={i}
              className={`[grid-area:1/1] transition-opacity duration-300 ${i === at ? "" : "invisible opacity-0"}`}
            >
              <Panel panel={s.panel} />
            </div>
          ))}
        </div>
        <div className="flex items-center gap-2 border-t border-line px-4 py-2 sm:px-6">
          {!reduced && (
            <button
              type="button"
              aria-label={moving ? "Pause walkthrough" : "Play walkthrough"}
              onClick={() =>
                moving ? take(at) : take(at === LAST ? 0 : at, true)
              }
              className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full bg-cream text-[#141414] transition duration-200 hover:bg-white active:scale-95"
            >
              <Icon
                name={moving ? "pause" : "play"}
                className="size-5"
                stroke={2}
              />
            </button>
          )}
          <p
            className={`mr-auto tabular-nums text-[#a4a4a2] ${reduced ? "" : "pl-2"}`}
          >
            Step {at + 1} of {steps.length}
          </p>
          <Step
            icon="back"
            label="Previous step"
            disabled={at === 0}
            onClick={() => take(at - 1)}
          />
          <Step
            icon="chevron"
            label="Next step"
            disabled={at === LAST}
            onClick={() => take(at + 1)}
          />
        </div>
      </div>

      <div className="flex flex-col border-t border-line p-4 sm:p-6 lg:border-l lg:border-t-0">
        <h3 className="font-sans text-[1.125rem] font-[650] leading-6 text-ink">
          {story.title}
        </h3>
        <ol className="mt-3 flex flex-col gap-1">
          {steps.map((s, i) => {
            const on = i === at;
            return (
              <li key={s.text}>
                <button
                  type="button"
                  aria-current={on ? "step" : undefined}
                  onClick={() => take(i)}
                  className={`grid min-h-[3.75rem] w-full cursor-pointer grid-cols-[1.75rem_minmax(0,1fr)] items-center rounded-[0.625rem] border px-3 py-2 text-left transition-colors duration-200 ${
                    on
                      ? s.fails
                        ? "border-danger/50 bg-danger/[0.08]"
                        : "border-white/[0.1] bg-white/[0.07]"
                      : "border-transparent hover:bg-white/[0.035]"
                  }`}
                >
                  <Icon
                    name={s.icon}
                    className={`size-[1.0625rem] ${s.fails ? "text-danger" : "text-[#a4a4a2]"}`}
                  />
                  <span>
                    <span className="block text-[max(0.8125rem,12px)] leading-4 text-[#a4a4a2]">
                      {s.name}
                    </span>
                    <span
                      className={`mt-0.5 block font-medium leading-5 ${on ? "text-white" : "text-[#c4c4c2]"}`}
                    >
                      {s.text}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
        <div className="mt-4 border-t border-line pt-4 lg:mt-auto">
          <ActionLink
            to={review}
            className="flex h-11 w-full items-center justify-center gap-2 rounded-[0.5rem] border border-white/[0.1] bg-white/[0.04] font-medium text-[#ededeb] transition-colors duration-200 hover:border-white/[0.22] hover:text-white"
          >
            {review.label}
          </ActionLink>
        </div>
      </div>
    </div>
  );
}
