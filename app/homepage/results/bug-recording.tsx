"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useReducedMotion } from "../motion.tsx";
import { BugCard, type Take } from "./bug-card.tsx";

export type Moment = {
  text: string;
  /** A frame of the recording, for people who don't get the video. */
  image: string;
  alt: string;
  /** When the step starts, in seconds. */
  at: number;
  /** On a phone: the middle of what to show, in percent, and how close. */
  look?: [number, number, number];
};

/** The recording holds on its result. This is a little longer. */
const HOLD_MS = 1500;
/** After a jump the browser may land a moment before the step. */
const EARLY = 0.05;

/**
 * Plays a recording of the real app: the bug, then the fix. The steps beside it follow the video,
 * and lead to their place in it. Without video, each step shows its picture.
 */
export function BugRecording({
  name,
  before,
  after,
  intro,
  children,
}: {
  name: string;
  before: Moment[];
  after: Moment[];
  /** What the bug is, above the video. */
  intro: ReactNode;
  /** What came of it, below. */
  children: ReactNode;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const videos = {
    before: useRef<HTMLVideoElement>(null),
    after: useRef<HTMLVideoElement>(null),
  };
  const reduced = useReducedMotion();
  const [take, setTake] = useState<Take>("before");
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  /** The files load only once the recording is near the screen. */
  const [near, setNear] = useState(false);
  const [failed, setFailed] = useState(false);
  const [narrow, setNarrow] = useState(false);
  // The visitor's own choice wins over starting when the video is in view.
  const chose = useRef(false);
  const moments = take === "before" ? before : after;
  const moment = moments[step]!;

  useEffect(() => {
    const phone = matchMedia("(max-width: 639px)");
    const read = () => setNarrow(phone.matches);
    read();
    phone.addEventListener("change", read);
    return () => phone.removeEventListener("change", read);
  }, []);

  useEffect(() => {
    const close = new IntersectionObserver(
      ([entry]) => entry!.isIntersecting && setNear(true),
      { rootMargin: "600px 0px" },
    );
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (!entry!.isIntersecting) setPlaying(false);
        else if (!chose.current && !reduced) setPlaying(true);
      },
      { threshold: 0.6 },
    );
    close.observe(stage.current!);
    seen.observe(stage.current!);
    return () => {
      close.disconnect();
      seen.disconnect();
    };
  }, [reduced]);

  useEffect(() => {
    const video = videos[take].current;
    if (!playing || !near || !video) return;
    if (ended) {
      const next = setTimeout(() => {
        // Show the bug, then the fix, then stop on the fix.
        if (take === "before") go("after", 0);
        else setPlaying(false);
      }, HOLD_MS);
      return () => clearTimeout(next);
    }
    // Refused when the browser saves power. The visitor can still press Play.
    video.play().catch((error: DOMException) => {
      if (error.name === "NotAllowedError") setPlaying(false);
    });
    let frame = requestAnimationFrame(function follow() {
      const time = video.currentTime + EARLY;
      setStep(
        Math.max(
          0,
          moments.findLastIndex(({ at }) => at <= time),
        ),
      );
      frame = requestAnimationFrame(follow);
    });
    return () => {
      cancelAnimationFrame(frame);
      video.pause();
    };
  }, [playing, near, take, ended]);

  function go(nextTake: Take, nextStep: number) {
    const video = videos[nextTake].current;
    const { at } = (nextTake === "before" ? before : after)[nextStep]!;
    if (video) video.currentTime = at;
    setEnded(false);
    setTake(nextTake);
    setStep(nextStep);
  }
  function choose(nextTake: Take, nextStep: number) {
    chose.current = true;
    go(nextTake, nextStep);
    setPlaying(!failed);
  }
  function toggle() {
    chose.current = true;
    if (!playing && ended) go(take === "before" ? "after" : "before", 0);
    setPlaying(!playing);
  }

  const action = playing
    ? "Pause"
    : !ended
      ? "Play"
      : take === "before"
        ? "Play the fix"
        : "Play again";
  // A phone's square stage looks closer at the part that matters. It is this many picture heights tall.
  const tall = narrow ? 1.6 : 1;
  const [x, y, zoom] = (narrow && moment.look) || [50, 50, tall];
  const camera = (at: number, size: number) =>
    Math.min(0, Math.max(100 * (size - zoom), 50 * size - at * zoom));

  return (
    <BugCard
      name={name}
      intro={intro}
      take={take}
      onTake={(value) => choose(value, 0)}
      play={failed ? undefined : { action, playing, toggle }}
      steps={moments.map(({ text }) => text)}
      step={step}
      onStep={(index) => choose(take, index)}
      stage={
        <div
          ref={stage}
          className="relative aspect-square w-full overflow-hidden sm:aspect-[1120/700]"
        >
          <div
            className="absolute left-0 top-0 aspect-[1120/700] w-full origin-top-left transition-transform duration-700 ease-out motion-reduce:transition-none"
            style={{
              transform: `translate(${camera(x, 1)}%, ${camera(y, tall)}%) scale(${zoom})`,
            }}
          >
            <img
              src={moment.image}
              alt={moment.alt}
              width={1120}
              height={700}
              loading="lazy"
              data-shown
              className="absolute inset-0 size-full"
            />
            {!failed &&
              (["before", "after"] as const).map((each) => {
                const file = (each === "before" ? before : after)[0]!.image;
                const source = file.replace(/-1\.webp$/, "");
                return (
                  // The picture under it carries the description.
                  <video
                    key={each}
                    ref={videos[each]}
                    aria-hidden="true"
                    tabIndex={-1}
                    muted
                    playsInline
                    disablePictureInPicture
                    // The fix loads while the bug plays.
                    preload={
                      near && (each === take || playing) ? "auto" : "none"
                    }
                    width={1120}
                    height={700}
                    onEnded={() => setEnded(true)}
                    className={`absolute inset-0 size-full ${each === take ? "" : "invisible"}`}
                  >
                    <source src={`${source}.webm`} type="video/webm" />
                    <source
                      src={`${source}.mp4`}
                      type="video/mp4"
                      onError={() => setFailed(true)}
                    />
                  </video>
                );
              })}
          </div>
        </div>
      }
    >
      {children}
    </BugCard>
  );
}
