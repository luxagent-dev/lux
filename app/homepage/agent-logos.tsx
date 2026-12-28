"use client";

import { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "./motion.tsx";

const REST = 1100;
const MELT = 520;

/** Safari turns the colors inside the filter white, so logos fade there and don't melt. */
const melts = () => !navigator.vendor.startsWith("Apple");

/** One logo at a part of its way in: soft and faint at first, sharp and whole at 1. */
function set(logo: HTMLElement, part: number, soft = false) {
  logo.style.opacity = part <= 0 ? "0" : String(part ** 0.45);
  logo.style.filter =
    soft && part > 0 && part < 1
      ? `blur(${Math.min(5, 1.1 / part - 1.1)}px)`
      : "";
}

/**
 * The logos of coding agents, one after the other in one place. Both blur while one takes the
 * other's place, and the filter around them gives the mix a hard edge again, so they melt into
 * each other. At rest there is no filter, and off the screen nothing runs.
 */
export function AgentLogos({ files }: { files: string[] }) {
  const box = useRef<HTMLSpanElement>(null);
  const still = useReducedMotion();
  const [near, setNear] = useState(false);

  // The others load when the section is about to come into view.
  useEffect(() => {
    if (still) return;
    const view = new IntersectionObserver(
      ([entry]) => {
        if (!entry!.isIntersecting) return;
        setNear(true);
        view.disconnect();
      },
      { rootMargin: "600px" },
    );
    view.observe(box.current!);
    return () => view.disconnect();
  }, [still]);

  useEffect(() => {
    if (!near || still) return;
    const melt = box.current!;
    const logos = [...melt.children] as HTMLImageElement[];
    let at = 0;
    let seen = false;
    let timer = 0;
    let frame = 0;

    const settle = () => {
      cancelAnimationFrame(frame);
      melt.style.filter = "";
      logos.forEach((logo, index) => set(logo, Number(index === at)));
    };
    const change = () => {
      const from = logos[at]!;
      const next = (at + 1) % logos.length;
      const to = logos[next]!;
      if (!to.complete || !to.naturalWidth) return plan();
      let start = 0;
      const soft = melts();
      const step = (now: number) => {
        start ||= now;
        const part = (now - start) / MELT;
        if (part >= 1) {
          at = next;
          settle();
          return plan();
        }
        const way = part * part * (3 - 2 * part);
        // Not before both show, or the first logo loses its soft edge while it is alone.
        if (soft && way > 0) melt.style.filter = "url(#melt)";
        set(from, 1 - way, soft);
        set(to, way, soft);
        frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
    };
    const plan = () => {
      clearTimeout(timer);
      if (seen && !document.hidden) timer = window.setTimeout(change, REST);
    };
    const again = () => {
      settle();
      plan();
    };
    const view = new IntersectionObserver(([entry]) => {
      seen = entry!.isIntersecting;
      again();
    });
    view.observe(melt);
    document.addEventListener("visibilitychange", again);
    return () => {
      view.disconnect();
      document.removeEventListener("visibilitychange", again);
      clearTimeout(timer);
      at = 0;
      settle();
    };
  }, [near, still]);

  return (
    <span className="connection-logo connection-agents" aria-hidden="true">
      <svg width="0" height="0" className="absolute">
        <filter
          id="melt"
          x="-30%"
          y="-30%"
          width="160%"
          height="160%"
          colorInterpolationFilters="sRGB"
        >
          <feColorMatrix values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 16 -6" />
        </filter>
      </svg>
      <span ref={box} className="agent-logos">
        {(near ? files : files.slice(0, 1)).map((file) => (
          <img
            key={file}
            src={file}
            alt=""
            width={40}
            height={40}
            loading={near ? "eager" : "lazy"}
          />
        ))}
      </span>
    </span>
  );
}
