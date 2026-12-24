"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { FilterTabs } from "../web/filter-tabs";
import { PauseIcon, PlayIcon } from "../web/icons";
import styles from "./evidence.module.css";

// Points and boxes are percentages of the picture.
export type Frame = {
  text: string;
  image: string;
  alt: string;
  // Where the person clicks or types to reach the next picture.
  pointer?: [number, number];
  // What to look at once this picture is showing.
  mark?: [number, number, number, number];
};
export type Take = "before" | "after";

const MOVE_MS = 650;
// Long enough to read the step before the pointer acts.
const readMs = (text: string) => 1100 + text.length * 22;
const HOLD_MS = 5200;

// Plays the steps of a bug report over pictures of the app. A pointer moves to
// each click, then the picture changes as the app did.
export function Replay({
  name,
  before,
  after,
  children,
}: {
  name: string;
  before: Frame[];
  after: Frame[];
  // What the bug is, shown beside the picture.
  children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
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
    const phone = matchMedia("(max-width: 700px)");
    const read = () => setNarrow(phone.matches);
    read();
    phone.addEventListener("change", read);
    const still = matchMedia("(prefers-reduced-motion: reduce)");
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (!entry!.isIntersecting) setPlaying(false);
        else if (!chose.current && !still.matches) setPlaying(true);
      },
      { threshold: 0.6 },
    );
    seen.observe(root.current!);
    return () => {
      phone.removeEventListener("change", read);
      seen.disconnect();
    };
  }, []);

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
    <div ref={root} className={styles.replay}>
      <div className={styles.bugHead}>{children}</div>
      <div className={styles.stage}>
        <div
          className={styles.camera}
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
            />
          ))}
          {frame.mark && (
            <span
              key={`${take}-${step}`}
              className={styles.mark}
              data-take={take}
              style={{
                left: `${frame.mark[0]}%`,
                top: `${frame.mark[1]}%`,
                width: `${frame.mark[2]}%`,
                height: `${frame.mark[3]}%`,
              }}
            />
          )}
          <span
            className={styles.pointer}
            data-acting={acting || undefined}
            data-gone={last || undefined}
            style={{
              left: `${pointer[0]}%`,
              top: `${pointer[1]}%`,
              "--zoom": zoom,
            }}
          />
        </div>
        {/* design-system: native button: sits on the picture, outside the app theme. */}
        <button
          type="button"
          className={styles.stageControl}
          aria-label={`${action}: ${name}`}
          onClick={toggle}
        >
          {playing ? <PauseIcon size={18} /> : <PlayIcon size={18} />}
          {action}
        </button>
      </div>
      <div className={styles.replaySteps}>
        <FilterTabs
          label={`Version of ${name}`}
          variant="pills"
          value={take}
          options={
            [
              ["before", "The bug"],
              ["after", "After the fix"],
            ] as const
          }
          onChange={(value) => show(value, 0)}
        />
        <ol>
          {frames.map(({ text }, index) => (
            <li key={text} data-done={index < step || undefined}>
              {/* design-system: native button: a whole step is the control. */}
              <button
                type="button"
                aria-current={index === step ? "step" : undefined}
                onClick={() => show(take, index)}
              >
                {text}
              </button>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
