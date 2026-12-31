"use client";

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { Icon } from "../icons.tsx";
import { useReducedMotion } from "../motion.tsx";
import { join, pause, play, takeTurns, type Player } from "./replay-turn.ts";

// Points and boxes are percentages of the picture.
export type Frame = {
  text: string;
  image: string;
  alt: string;
  /** Where the person clicks or types to reach the next picture. */
  pointer?: [number, number];
  /** What to look at once this picture is showing. */
  mark?: [number, number, number, number];
};
type Take = "before" | "after";
const TAKES = [
  ["before", "The bug"],
  ["after", "After the fix"],
] as const;

// In seconds. The last step has what went wrong, or what is right now.
const STEP = 2.6;
const LAST = 3.6;
/** Far enough into a step to see its mark, for a replay that stands still. */
const SETTLED = 0.21;

const part = (at: number, from: number, to: number) =>
  Math.min(1, Math.max(0, (at - from) / (to - from)));
const ease = (at: number) =>
  at < 0.5 ? 4 * at ** 3 : 1 - (-2 * at + 2) ** 3 / 2;
const share = (value: number) => `${value * 100}%`;

/**
 * Plays the steps of a bug report over pictures of the app, again and again while it is in view.
 * A pointer moves to each click, then the picture changes as the app did. The bar below has a
 * part for each step, and can be dragged.
 */
export function Replay({
  name,
  before,
  after,
}: {
  name: string;
  before: Frame[];
  after: Frame[];
}) {
  const takes = { before, after };
  const reduced = useReducedMotion();
  const [take, setTake] = useState<Take>("before");
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState(false);
  // A pause by the visitor holds until they press play.
  const [held, setHeld] = useState(false);
  // The button shows for a moment after the mouse moves over the picture.
  const [awake, setAwake] = useState(false);
  const rest = useRef(0);

  const stage = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const mark = useRef<HTMLSpanElement>(null);
  const pointer = useRef<SVGSVGElement>(null);
  const ring = useRef<HTMLSpanElement>(null);
  /** The step it is at, and how far into it, from 0 to 1. */
  const at = useRef<[number, number]>([0, SETTLED]);
  const dragging = useRef(false);
  const player = useRef<Player>(null);

  const frames = takes[take];
  const last = frames.length - 1;

  const draw = () => {
    const [step, into] = at.current;
    const frame = frames[step]!;
    const pictures = stage.current!.querySelectorAll<HTMLElement>(
      `[data-take="${take}"]`,
    );
    stage.current!.querySelectorAll<HTMLElement>("img").forEach((picture) => {
      picture.style.opacity = "0";
      picture.style.zIndex = "0";
    });
    // A new picture fades in over the last one.
    const fade = step && !reduced ? part(into, 0, 0.07) : 1;
    pictures[step]!.style.opacity = String(fade);
    pictures[step]!.style.zIndex = "1";
    if (fade < 1) pictures[step - 1]!.style.opacity = "1";

    const box = mark.current!.style;
    if (frame.mark) {
      const [left, top, width, height] = frame.mark;
      box.left = `${left}%`;
      box.top = `${top}%`;
      box.width = `${width}%`;
      box.height = `${height}%`;
      box.opacity = String(part(into, 0.12, 0.2));
    } else box.opacity = "0";

    // The pointer rests where it last clicked, then leaves for the next place.
    const from = frames.slice(0, step).findLast(({ pointer }) => pointer)
      ?.pointer ?? [52, 62];
    const to = frame.pointer ?? from;
    const way = reduced ? 1 : ease(part(into, 0.22, 0.68));
    const x = `${from[0] + (to[0] - from[0]) * way}%`;
    const y = `${from[1] + (to[1] - from[1]) * way}%`;
    const used = frames.slice(0, step + 1).some(({ pointer }) => pointer);
    const arrow = pointer.current!.style;
    arrow.left = x;
    arrow.top = y;
    arrow.opacity = String(
      !used ? 0 : step === last ? 1 - part(into, 0.1, 0.2) : 1,
    );
    const click = frame.pointer && !reduced ? part(into, 0.74, 0.96) : 0;
    const circle = ring.current!.style;
    circle.left = x;
    circle.top = y;
    circle.opacity = String(click && 1 - click);
    circle.transform = `scale(${0.3 + click * 0.9})`;

    bar
      .current!.querySelectorAll<HTMLElement>("[data-fill]")
      .forEach((fill, index) => {
        fill.style.width = share(index < step ? 1 : index > step ? 0 : into);
      });
  };
  const go = (step: number, into = playing ? 0 : SETTLED) => {
    at.current = [step, into];
    setStep(step);
    draw();
  };
  const advance = (seconds: number) => {
    if (dragging.current) return;
    const [step, into] = at.current;
    const next = into + seconds / (step === last ? LAST : STEP);
    if (next < 1) {
      at.current = [step, next];
      draw();
    } else go(step === last ? 0 : step + 1, 0);
  };

  // The clock always meets the functions of the latest render.
  const latest = useRef(advance);
  useLayoutEffect(() => {
    latest.current = advance;
    draw();
  });

  useEffect(() => {
    const me: Player = {
      seen: 0,
      wants: false,
      advance: (seconds) => latest.current(seconds),
      onTurn: setPlaying,
    };
    player.current = me;
    const leave = join(me);
    const view = new IntersectionObserver(
      (entries) => {
        // A jump down the page can report "out" and "in" at once. The last is true.
        me.seen = entries.at(-1)!.intersectionRatio;
        takeTurns();
      },
      { threshold: [0, 0.25, 0.5, 0.75, 1] },
    );
    view.observe(stage.current!);
    return () => {
      view.disconnect();
      leave();
    };
  }, []);

  const stopped = held || reduced;
  useEffect(() => {
    player.current!.wants = !stopped;
    takeTurns();
  }, [stopped]);

  useEffect(() => () => clearTimeout(rest.current), []);

  const toggle = () => {
    if (playing) pause(player.current!);
    else play(player.current!);
    setHeld(playing);
  };
  const choose = (next: Take) => {
    at.current = [0, playing ? 0 : SETTLED];
    setStep(0);
    setTake(next);
  };
  const wake = (event: PointerEvent) => {
    if (event.pointerType === "touch") return;
    setAwake(true);
    clearTimeout(rest.current);
    rest.current = window.setTimeout(() => setAwake(false), 1600);
  };
  const seek = (event: PointerEvent) => {
    const parts = [...bar.current!.children].map((part) =>
      part.getBoundingClientRect(),
    );
    // The gap after a step is still that step.
    const next = parts.findIndex(({ left }) => event.clientX < left);
    const step = next < 0 ? last : Math.max(0, next - 1);
    const { left, width } = parts[step]!;
    go(step, Math.min(0.999, part(event.clientX, left, left + width)));
  };
  const keys = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    const [step, into] = at.current;
    if (event.key === "ArrowRight") go(step === last ? 0 : step + 1);
    else if (event.key === "ArrowLeft")
      go(step && into <= 0.35 ? step - 1 : step);
    else if (event.target !== bar.current) return;
    // A button has its own way with the space bar.
    else if (event.key === " ") toggle();
    else if (event.key === "Home") go(0);
    else if (event.key === "End") go(last);
    else return;
    event.preventDefault();
  };

  return (
    // The arrow keys belong to the replay while something in it has focus.
    <div role="group" aria-label={`Replay of ${name}`} onKeyDown={keys}>
      <div className="mb-[12px] flex flex-wrap items-center justify-between gap-3 font-ui text-[14px] font-medium">
        <div
          role="group"
          aria-label={`Version of ${name}`}
          className="flex gap-[8px]"
        >
          {TAKES.map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={take === value}
              onClick={() => choose(value)}
              className={`flex h-[32px] cursor-pointer items-center whitespace-nowrap rounded-[0.4375rem] px-[12px] transition-colors max-sm:px-[10px] pointer-coarse:h-[44px] ${take === value ? "bg-[#262626] text-ink" : "text-[#949494] hover:text-ink"}`}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="text-right leading-[1.2] text-[#949494]">{name}</span>
      </div>

      <div className="relative">
        <div
          ref={stage}
          className="relative isolate aspect-[1120/700] overflow-hidden rounded-[4px] bg-card outline outline-line-strong"
        >
          {TAKES.map(([value]) =>
            takes[value].map(({ image, alt }, index) => {
              const shown = value === take && index === step;
              return (
                <img
                  key={image}
                  src={image}
                  alt={shown ? alt : ""}
                  aria-hidden={!shown}
                  width={1120}
                  height={700}
                  loading="lazy"
                  draggable={false}
                  data-take={value}
                  data-shown={shown || undefined}
                  className="absolute inset-0 size-full"
                  // From here on, draw() sets it.
                  style={{ opacity: value === "before" && !index ? 1 : 0 }}
                />
              );
            }),
          )}
          <span
            ref={mark}
            aria-hidden="true"
            className={`absolute z-2 rounded-[0.25rem] opacity-0 outline-2 outline-offset-4 ${step < last ? "outline-highlight" : take === "before" ? "outline-danger" : "outline-success"}`}
          />
          <span
            ref={ring}
            aria-hidden="true"
            className="absolute z-2 -m-[17px] size-[34px] rounded-full border-2 border-highlight opacity-0"
          />
          {/* The homepage replay's pointer. Its tip is on the point. */}
          <svg
            ref={pointer}
            viewBox="0 0 20 20"
            aria-hidden="true"
            className="absolute z-2 size-[24px] -translate-x-[15%] -translate-y-[12.5%] opacity-0"
            fill="var(--color-highlight)"
            stroke="#0a0a0a"
            strokeWidth="1.2"
          >
            <path d="M3 2.5 17 9l-6 2-2.5 6L3 2.5Z" />
          </svg>
        </div>
        {/* The whole picture pauses and plays. A swipe over it scrolls the page. */}
        <button
          type="button"
          aria-label={`${playing ? "Pause" : "Play"} the replay of ${name}`}
          onClick={toggle}
          onPointerMove={wake}
          onPointerLeave={() => setAwake(false)}
          className="group absolute inset-0 grid cursor-pointer place-items-center rounded-[4px]"
        >
          <span
            className={`grid size-[60px] place-items-center rounded-full bg-page/80 text-ink backdrop-blur-sm transition-opacity duration-200 group-focus-visible:opacity-100 ${awake || held || (reduced && !playing) ? "opacity-100" : "opacity-0"}`}
          >
            <Icon name={playing ? "pause" : "play"} className="size-[26px]" />
          </span>
        </button>
      </div>

      <div
        ref={bar}
        role="slider"
        tabIndex={0}
        aria-label={`Step in the replay of ${name}`}
        aria-valuemin={1}
        aria-valuemax={frames.length}
        aria-valuenow={step + 1}
        aria-valuetext={frames[step]!.text}
        onPointerDown={(event) => {
          if (event.button) return;
          dragging.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
          seek(event);
        }}
        onPointerMove={(event) => dragging.current && seek(event)}
        onLostPointerCapture={() => {
          dragging.current = false;
        }}
        className="group mt-[4px] flex h-[28px] cursor-pointer touch-none select-none items-center gap-[8px] rounded-[0.25rem] pointer-coarse:h-[44px]"
      >
        {frames.map(({ text }, index) => (
          <span
            key={text}
            className="h-[3px] min-w-0 flex-1 overflow-hidden rounded-[0.25rem] bg-[#262626] transition-transform duration-150 group-hover:scale-y-200 group-active:scale-y-200"
          >
            <span
              data-fill
              className={`block h-full ${index < last ? "bg-[#c4c4c2]" : take === "before" ? "bg-danger" : "bg-success"}`}
              style={{ width: 0 }}
            />
          </span>
        ))}
      </div>
      {/* The steps of both versions share one place, so its height never changes. A phone has room
          for the current step only. */}
      <div className="grid *:[grid-area:1/1]">
        {TAKES.map(([value]) => (
          <ol
            key={value}
            aria-hidden={value !== take}
            className={`grid gap-x-[8px] max-sm:*:[grid-area:1/1] sm:auto-cols-fr sm:grid-flow-col ${value === take ? "" : "invisible"}`}
          >
            {takes[value].map(({ text }, index) => {
              const on = index === step;
              return (
                <li key={text} className={on ? "" : "max-sm:invisible"}>
                  {/* The keyboard has the bar above, so the steps don't add stops for it. */}
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-current={on ? "step" : undefined}
                    onClick={() => go(index)}
                    className={`flex min-h-[24px] w-full cursor-pointer text-left text-[14px] font-medium leading-[1.4] transition-colors duration-200 hover:text-ink ${on ? "text-ink" : "text-[#858585]"}`}
                  >
                    {text}
                  </button>
                </li>
              );
            })}
          </ol>
        ))}
      </div>
    </div>
  );
}
