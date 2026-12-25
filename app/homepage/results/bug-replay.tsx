"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "../icons.tsx";
import { useReducedMotion } from "../motion.tsx";
import { Segmented } from "../segmented.tsx";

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

const MOVE_MS = 650;
// Long enough to read the step before the pointer acts.
const readMs = (text: string) => 1100 + text.length * 22;
const HOLD_MS = 5200;

/**
 * Plays the steps of a bug report over pictures of the app. A pointer moves to
 * each click, then the picture changes as the app did.
 */
export function BugReplay({
  name,
  before,
  after,
  intro,
  children,
}: {
  name: string;
  before: Frame[];
  after: Frame[];
  /** What the bug is, above the picture. */
  intro: ReactNode;
  /** What came of it, below. */
  children: ReactNode;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const [take, setTake] = useState<Take>("before");
  const [step, setStep] = useState(0);
  const [acting, setActing] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [narrow, setNarrow] = useState(false);
  // The visitor's own choice wins over starting when the replay is in view.
  const chose = useRef(false);
  const frames = take === "before" ? before : after;
  const frame = frames[step]!;
  const last = step === frames.length - 1;

  useEffect(() => {
    const phone = matchMedia("(max-width: 639px)");
    const read = () => setNarrow(phone.matches);
    read();
    phone.addEventListener("change", read);
    return () => phone.removeEventListener("change", read);
  }, []);

  useEffect(() => {
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (!entry!.isIntersecting) setPlaying(false);
        else if (!chose.current && !reduced) setPlaying(true);
      },
      { threshold: 0.6 },
    );
    seen.observe(stage.current!);
    return () => seen.disconnect();
  }, [reduced]);

  useEffect(() => {
    if (!playing) return;
    if (last) {
      const again = setTimeout(() => {
        // Show the bug, then the fix, then stop on the fix.
        if (take === "before") {
          setTake("after");
          setStep(0);
        } else setPlaying(false);
      }, HOLD_MS);
      return () => clearTimeout(again);
    }
    const act = setTimeout(() => setActing(true), readMs(frame.text));
    const next = setTimeout(
      () => {
        setActing(false);
        setStep(step + 1);
      },
      readMs(frame.text) + (frame.pointer ? MOVE_MS + 260 : 0),
    );
    return () => {
      clearTimeout(act);
      clearTimeout(next);
    };
  }, [playing, take, step, last, frame]);

  function show(nextTake: Take, nextStep: number) {
    chose.current = true;
    setPlaying(false);
    setActing(false);
    setTake(nextTake);
    setStep(nextStep);
  }
  function toggle() {
    chose.current = true;
    if (!playing && last) {
      setTake(take === "before" ? "after" : "before");
      setStep(0);
    }
    setActing(false);
    setPlaying(!playing);
  }

  const action = playing
    ? "Pause"
    : !last
      ? "Play"
      : take === "before"
        ? "Play the fix"
        : "Play again";
  // The pointer rests where it last clicked, then leaves for the next place.
  const from = frames.slice(0, step).findLast(({ pointer }) => pointer)
    ?.pointer ?? [50, 104];
  const pointer = acting && frame.pointer ? frame.pointer : from;
  // Phones look closer at the part that matters.
  const focus: [number, number] =
    acting && frame.pointer
      ? frame.pointer
      : frame.mark
        ? [frame.mark[0] + frame.mark[2] / 2, frame.mark[1] + frame.mark[3] / 2]
        : (frame.pointer ?? [50, 50]);
  // A phone's square stage is this many picture heights tall.
  const tall = narrow ? 1.6 : 1;
  const zoom = narrow
    ? Math.max(tall, Math.min(2.4, frame.mark ? 92 / frame.mark[2] : 2.4))
    : 1;
  const camera = (at: number, size: number) =>
    Math.min(0, Math.max(100 * (size - zoom), 50 * size - at * zoom));

  return (
    <div className="overflow-hidden rounded-[1.25rem] border border-line-strong bg-card">
      <div className="p-5 sm:p-8">{intro}</div>
      <div className="grid border-t border-line lg:grid-cols-[minmax(0,1fr)_23rem]">
        <div className="flex items-center bg-[#111]">
          <div
            ref={stage}
            className="relative aspect-square w-full overflow-hidden sm:aspect-[1120/700]"
          >
            <div
              className="absolute left-0 top-0 aspect-[1120/700] w-full origin-top-left transition-transform duration-700 ease-out motion-reduce:transition-none"
              style={{
                transform: `translate(${camera(focus[0], 1)}%, ${camera(focus[1], tall)}%) scale(${zoom})`,
              }}
            >
              {frames.map(({ image, alt }, index) => (
                <img
                  key={`${take}-${image}-${index}`}
                  src={image}
                  alt={index === step ? alt : ""}
                  aria-hidden={index !== step}
                  width={1120}
                  height={700}
                  loading="lazy"
                  data-shown={index === step || undefined}
                  className={`absolute inset-0 size-full ${index === step ? "" : "invisible"}`}
                />
              ))}
              {frame.mark && (
                <span
                  key={`${take}-${step}`}
                  aria-hidden="true"
                  className={`pop absolute rounded-[0.25rem] outline-2 outline-offset-2 ${!last ? "outline-highlight" : take === "before" ? "outline-danger" : "outline-success"}`}
                  style={{
                    left: `${frame.mark[0]}%`,
                    top: `${frame.mark[1]}%`,
                    width: `${frame.mark[2]}%`,
                    height: `${frame.mark[3]}%`,
                  }}
                />
              )}
              {/* The homepage replay's pointer. Its tip is on the point. */}
              <svg
                viewBox="0 0 20 20"
                aria-hidden="true"
                className={`absolute size-6 origin-[15%_12.5%] transition-[left,top,opacity] duration-[650ms] ease-in-out motion-reduce:transition-none ${last ? "opacity-0" : ""}`}
                fill="var(--color-highlight)"
                stroke="#0a0a0a"
                strokeWidth="1.2"
                style={{
                  left: `${pointer[0]}%`,
                  top: `${pointer[1]}%`,
                  transform: `translate(-15%, -12.5%) scale(${1 / zoom})`,
                }}
              >
                <path d="M3 2.5 17 9l-6 2-2.5 6L3 2.5Z" />
              </svg>
            </div>
          </div>
        </div>
        <div className="border-t border-line p-4 sm:p-6 lg:border-l lg:border-t-0">
          <Segmented
            label={`Version of ${name}`}
            value={take}
            options={[
              ["before", "The bug"],
              ["after", "After the fix"],
            ]}
            onChange={(value) => show(value, 0)}
            className="w-full [&>button]:flex-1"
          />
          <button
            type="button"
            aria-label={`${action}: ${name}`}
            onClick={toggle}
            className="mt-2 flex h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-[0.625rem] border border-line-strong bg-[#111] font-ui text-[max(0.9375rem,13px)] font-medium text-ink transition-colors hover:bg-[#262626]"
          >
            <Icon
              name={playing ? "pause" : "play"}
              className="size-[1.25rem]"
            />
            {action}
          </button>
          <ol className="mt-4 flex flex-col gap-1">
            {frames.map(({ text }, index) => {
              const on = index === step;
              const failing = take === "before" && index === frames.length - 1;
              return (
                <li key={text}>
                  <button
                    type="button"
                    aria-current={on ? "step" : undefined}
                    onClick={() => show(take, index)}
                    className={`grid min-h-[3.25rem] w-full cursor-pointer grid-cols-[1.5rem_minmax(0,1fr)] items-center rounded-[0.625rem] border px-3 py-2 text-left text-[max(0.9375rem,13px)] font-medium leading-5 transition-colors duration-200 ${
                      on
                        ? failing
                          ? "border-danger/50 bg-danger/[0.08] text-white"
                          : "border-white/[0.12] bg-white/[0.05] text-white"
                        : "border-transparent text-[#c4c4c2] hover:bg-white/[0.03]"
                    }`}
                  >
                    <span
                      className={`tabular-nums ${failing ? "text-danger" : "text-[#949494]"}`}
                    >
                      {index + 1}
                    </span>
                    {text}
                  </button>
                </li>
              );
            })}
          </ol>
        </div>
      </div>
      {children}
    </div>
  );
}
