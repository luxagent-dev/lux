"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { momentOf, planFlight, STILL, viewOf } from "./code-flight.ts";
import { measureCharacter, openScene, type Scene } from "./code-gl.ts";
import { useReducedMotion } from "./motion.tsx";

/*
 * The flight behind the headline (see code-flight.ts). It is decoration, so it comes last: the
 * headline never waits for it, and if it can't be drawn a picture of it takes its place.
 */

/** Sharper than this can't be seen in motion, and costs more than twice as much on a new phone. */
const SHARPEST = 2;
const COARSE = 1.25;
/** Milliseconds between frames before it counts as late, and how many may add up. */
const LATE = 24;
const VERY_LATE = 50;
const TOO_LATE = 900;

const PHONE = "(max-width: 1023px)";
const watchPhone = (changed: () => void) => {
  const query = window.matchMedia(PHONE);
  query.addEventListener("change", changed);
  return () => query.removeEventListener("change", changed);
};

/** When the browser has nothing better to do. Safari can't say, so there it is soon. */
const idle = () =>
  new Promise<void>((resolve) => {
    if ("requestIdleCallback" in window)
      window.requestIdleCallback(() => resolve(), { timeout: 500 });
    else setTimeout(resolve, 30);
  });

function Still() {
  return (
    <picture>
      <source media={PHONE} srcSet="/landing/hero-phone.webp" />
      <img
        src="/landing/hero.webp"
        alt=""
        data-hero-still=""
        className="absolute inset-0 size-full object-cover object-top"
      />
    </picture>
  );
}

export function CodeBackground() {
  const host = useRef<HTMLDivElement>(null);
  const cursor = useRef<SVGSVGElement>(null);
  const reduced = useReducedMotion();
  const phone = useSyncExternalStore(
    watchPhone,
    () => window.matchMedia(PHONE).matches,
    () => null,
  );
  const [state, setState] = useState<"waiting" | "drawn" | "plain">("waiting");

  useEffect(() => {
    const box = host.current;
    const arrow = cursor.current;
    if (!box || !arrow || phone === null) return;
    const canvas = document.createElement("canvas");
    canvas.className = "absolute inset-0 size-full";
    const charWidth = measureCharacter();
    const flight = charWidth ? planFlight(phone, charWidth) : null;
    let scene: Scene | null = null;
    let closed = false;
    let raf = 0;
    let clock = reduced ? STILL : 0;
    let last = 0;
    let late = 0;
    let sharpest = SHARPEST;
    let visible = false;
    let stopped = reduced;

    const draw = () => {
      const width = box.clientWidth;
      const height = box.clientHeight;
      if (!scene || !flight || !width || !height) return;
      const view = viewOf(phone, width, box.closest("section")!.clientHeight);
      const moment = momentOf(flight, view, clock);
      scene.draw(
        moment,
        view,
        height,
        Math.min(sharpest, window.devicePixelRatio || 1),
      );
      const { x, y, scale } = moment.pointer;
      arrow.style.width = `${view.pointer}px`;
      arrow.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    };
    const tick = (now: number) => {
      raf = 0;
      if (!visible || !scene) return;
      const took = last ? now - last : 0;
      last = now;
      // Now and then a frame is late. When most are, it gets coarser, and if that is not enough it
      // stays as a still picture.
      const limit = sharpest === SHARPEST ? LATE : VERY_LATE;
      late = Math.max(0, late + Math.min(took, 150) - limit);
      if (late > TOO_LATE) {
        late = 0;
        if (sharpest === SHARPEST) sharpest = COARSE;
        else {
          stopped = true;
          clock = STILL;
        }
      }
      // time stands still while nobody can see it
      if (!stopped) clock += Math.min(took, 100) / 1000;
      draw();
      if (!stopped) raf = requestAnimationFrame(tick);
    };
    const go = () => {
      cancelAnimationFrame(raf);
      raf = 0;
      last = 0;
      if (visible && !document.hidden && !stopped && scene)
        raf = requestAnimationFrame(tick);
    };
    const open = async () => {
      try {
        const colors = getComputedStyle(box);
        const opened =
          flight &&
          (await openScene(
            canvas,
            flight,
            {
              page: "#040404",
              gold: colors.getPropertyValue("--color-highlight").trim(),
              blue: colors.getPropertyValue("--color-accent").trim(),
            },
            idle,
          ));
        if (closed) return opened?.close();
        scene = opened;
        draw();
      } catch (error) {
        // decoration must never take the page down
        console.error(error);
        scene = null;
      }
      if (closed) return;
      setState(scene ? "drawn" : "plain");
      go();
    };
    const lost = (event: Event) => {
      event.preventDefault();
      scene = null;
      if (!closed) setState("plain");
    };
    const restored = () => void open();

    box.prepend(canvas);
    canvas.addEventListener("webglcontextlost", lost);
    canvas.addEventListener("webglcontextrestored", restored);
    void idle().then(() => (closed ? undefined : open()));
    const resized = new ResizeObserver(draw);
    resized.observe(box);
    const seen = new IntersectionObserver(([entry]) => {
      visible = entry!.isIntersecting;
      go();
    });
    seen.observe(box);
    document.addEventListener("visibilitychange", go);
    return () => {
      closed = true;
      cancelAnimationFrame(raf);
      resized.disconnect();
      seen.disconnect();
      document.removeEventListener("visibilitychange", go);
      canvas.removeEventListener("webglcontextlost", lost);
      canvas.removeEventListener("webglcontextrestored", restored);
      scene?.close();
      canvas.remove();
      setState("waiting");
    };
  }, [phone, reduced]);

  return (
    <div
      aria-hidden="true"
      data-hero-background={state}
      className="hero-floor pointer-events-none relative select-none overflow-hidden"
    >
      <div
        ref={host}
        className={`absolute inset-0 transition-opacity duration-[400ms] ${state === "drawn" ? "" : "opacity-0"}`}
      >
        <svg
          ref={cursor}
          viewBox="0 0 24 26"
          className="absolute left-0 top-0 origin-[12%_8%] will-change-transform"
          style={{
            filter:
              "drop-shadow(0 0 16px rgb(237 194 107 / 0.5)) drop-shadow(0 2px 3px rgb(0 0 0 / 0.7))",
          }}
        >
          <path
            d="M3 2.2 20.6 13.4c.9.6.6 1.9-.5 2l-7.3 1-3.9 6.4c-.6.9-1.9.7-2.2-.3L2 3c-.2-.8.5-1.2 1-.8Z"
            fill="var(--color-cream)"
            stroke="#0a0a0a"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
        </svg>
      </div>
      {state === "plain" && <Still />}
      <noscript>
        <Still />
      </noscript>
    </div>
  );
}
