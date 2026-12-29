"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { momentOf, PACE, planFlight, stillOf, viewOf } from "./code-flight.ts";
import { measureCharacter, openScene, type Scene } from "./code-gl.ts";
import { inView, useReducedMotion } from "./motion.tsx";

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
  const reduced = useReducedMotion();
  const phone = useSyncExternalStore(
    watchPhone,
    () => window.matchMedia(PHONE).matches,
    () => null,
  );
  const [state, setState] = useState<"waiting" | "drawn" | "plain">("waiting");

  useEffect(() => {
    const box = host.current;
    if (!box || phone === null) return;
    const canvas = document.createElement("canvas");
    canvas.className = "absolute inset-0 size-full";
    const charWidth = measureCharacter();
    const flight = charWidth ? planFlight(phone, charWidth) : null;
    let scene: Scene | null = null;
    let closed = false;
    let raf = 0;
    const still = flight ? stillOf(flight) : 0;
    let clock = reduced ? still : 0;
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
      scene.draw(
        momentOf(flight, view, clock),
        view,
        height,
        Math.min(sharpest, window.devicePixelRatio || 1),
      );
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
          clock = still;
        }
      }
      // time stands still while nobody can see it
      if (!stopped) clock += (Math.min(took, 100) / 1000) * PACE;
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
    const seen = new IntersectionObserver((entries) => {
      visible = inView(entries);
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
      />
      {state === "plain" && <Still />}
      <noscript>
        <Still />
      </noscript>
    </div>
  );
}
