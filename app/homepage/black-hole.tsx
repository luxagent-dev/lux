"use client";

import { useEffect, useRef, useState } from "react";
import { inView, useReducedMotion } from "./motion.tsx";

/*
 * A black hole made of characters, computed on the graphics card (see black-hole-gl.ts). It is
 * decoration, so it loads when it is nearly on screen, and moves only while someone can see it.
 */

/** Most of the cost is showing a frame, so there are few. Both 60 and 120 Hz divide by it. */
const FPS = 20;
/** The browser is late when it leaves this many milliseconds between two frames of its own. */
const LATE = 42;
/** This many milliseconds late in all, and the picture stops where it is until it is seen again. */
const TOO_LATE = 500;
/** The moment it starts with, in seconds, which reduced motion keeps. */
const START = 6;

/** Where WebGL is missing, and without JavaScript. Its ground is black, so `lighten` leaves the page's own. */
function Still() {
  return (
    <img
      src="/landing/black-hole.webp"
      alt=""
      loading="lazy"
      className="absolute inset-0 size-full mix-blend-lighten"
    />
  );
}

/**
 * Calls back once the form beside the black hole is on the screen. While it loads, its heading is
 * missing or its place is marked busy.
 */
function afterForm(box: Element, ready: () => void) {
  const form = box.closest("main")!.querySelector("[data-scene-after]")!;
  let raf = 0;
  let timer = 0;
  const look = () => {
    if (!form.querySelector("h1") || form.querySelector("[aria-busy=true]"))
      return;
    changes.disconnect();
    // the frame that shows the form goes out first
    raf = requestAnimationFrame(() => {
      timer = window.setTimeout(ready);
    });
  };
  const changes = new MutationObserver(look);
  changes.observe(form, {
    subtree: true,
    childList: true,
    attributeFilter: ["aria-busy"],
  });
  look();
  return () => {
    changes.disconnect();
    cancelAnimationFrame(raf);
    clearTimeout(timer);
  };
}

/** As wide as `className` makes it. The whole black hole fits in. */
export function BlackHole({
  className = "",
  besideForm = false,
}: {
  className?: string;
  /**
   * It waits for the form. Drawing without a graphics card holds the page back, so a form gets the
   * still picture then.
   */
  besideForm?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const [state, setState] = useState<"waiting" | "drawn" | "plain">("waiting");

  useEffect(() => {
    const box = host.current!;
    const canvas = document.createElement("canvas");
    canvas.className = "absolute inset-0 size-full";
    let open: typeof import("./black-hole-gl.ts").openHole | null = null;
    let hole: Awaited<
      ReturnType<typeof import("./black-hole-gl.ts").openHole>
    > = null;
    let closed = false;
    let raf = 0;
    let last = 0;
    let seen = 0;
    let longest = 0;
    let clock = START;
    let late = 0;
    let visible = false;
    let slow = false;

    const measure = () => {
      hole?.measure();
      hole?.draw(clock);
    };
    const tick = (now: number) => {
      raf = 0;
      if (!hole || !visible || reduced || slow || document.hidden) return;
      const took = now - last;
      // measured between the screen's own frames, as a 40 Hz screen shows every second one after 50 ms
      longest = Math.max(longest, now - seen);
      seen = now;
      if (took >= 1000 / FPS - 2) {
        // now and then a frame is late; when most are, the last one stays as a still picture
        late = Math.max(0, late + Math.min(longest, 150) - LATE);
        longest = 0;
        if (late > TOO_LATE) {
          slow = true;
          return;
        }
        // a pause does not make it jump
        clock += Math.min(took, 100) / 1000;
        last = now;
        hole.draw(clock);
      }
      raf = requestAnimationFrame(tick);
    };
    const go = () => {
      if (!hole || !visible || reduced || slow || document.hidden || raf)
        return;
      last = seen = performance.now();
      raf = requestAnimationFrame(tick);
    };
    const start = async () => {
      try {
        const opened = (await open?.(canvas, besideForm)) ?? null;
        if (closed) return opened?.close();
        hole = opened;
        measure();
      } catch (error) {
        // decoration must never take the page down
        console.error(error);
        hole = null;
      }
      if (closed) return;
      setState(hole ? "drawn" : "plain");
      go();
    };
    const lost = (event: Event) => {
      event.preventDefault();
      hole = null;
      setState("plain");
    };

    canvas.addEventListener("webglcontextlost", lost);
    canvas.addEventListener("webglcontextrestored", start);
    box.prepend(canvas);
    const resized = new ResizeObserver(measure);
    resized.observe(box);
    const near = new IntersectionObserver(
      (entries) => {
        if (!inView(entries)) return;
        near.disconnect();
        import("./black-hole-gl.ts").then(
          ({ openHole }) => {
            if (closed) return;
            open = openHole;
            void start();
          },
          () => !closed && setState("plain"),
        );
      },
      { rootMargin: "75% 0px" },
    );
    let unwait = () => {};
    if (besideForm) unwait = afterForm(box, () => near.observe(box));
    else near.observe(box);
    const shown = new IntersectionObserver((entries) => {
      visible = inView(entries);
      // It may only have been busy for a moment, so it tries again the next time it is seen.
      if (!visible) {
        slow = false;
        late = 0;
      }
      go();
    });
    shown.observe(box);
    document.addEventListener("visibilitychange", go);
    return () => {
      closed = true;
      unwait();
      cancelAnimationFrame(raf);
      near.disconnect();
      shown.disconnect();
      resized.disconnect();
      document.removeEventListener("visibilitychange", go);
      canvas.removeEventListener("webglcontextlost", lost);
      canvas.removeEventListener("webglcontextrestored", start);
      hole?.close();
      canvas.remove();
      setState("waiting");
    };
  }, [reduced, besideForm]);

  return (
    <div
      aria-hidden="true"
      data-black-hole={state}
      className={`black-hole pointer-events-none relative select-none ${className}`}
    >
      <div
        ref={host}
        className={`absolute inset-0 transition-opacity duration-700 ${state === "drawn" ? "" : "opacity-0"}`}
      />
      {state === "plain" && <Still />}
      <noscript>
        <Still />
      </noscript>
    </div>
  );
}
