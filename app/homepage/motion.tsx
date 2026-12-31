"use client";

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";

const QUERY = "(prefers-reduced-motion: reduce)";
const subscribe = (cb: () => void) => {
  const m = window.matchMedia(QUERY);
  m.addEventListener("change", cb);
  return () => m.removeEventListener("change", cb);
};

export function useReducedMotion() {
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(QUERY).matches,
    () => false,
  );
}

/** A busy browser can report "out" and "in" at once. The last is true. */
export const inView = (entries: IntersectionObserverEntry[]) =>
  entries.at(-1)!.isIntersecting;

/**
 * "rest": the finished state (server render, reduced motion).
 * "armed": below the fold, waiting. "run": on screen, play once.
 */
export type Phase = "rest" | "armed" | "run";

export function usePhase(
  ref: RefObject<Element | null>,
  threshold = 0.5,
): Phase {
  const [phase, setPhase] = useState<Phase>("rest");
  const reduced = useReducedMotion();
  useEffect(() => {
    if (reduced || !ref.current) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (inView(entries)) {
          setPhase("run");
          io.disconnect();
        } else setPhase("armed");
      },
      { threshold },
    );
    io.observe(ref.current);
    return () => io.disconnect();
  }, [ref, threshold, reduced]);
  return reduced ? "rest" : phase;
}

export function useOnScreen(ref: RefObject<Element | null>, threshold = 0.25) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!ref.current) return;
    const io = new IntersectionObserver((entries) => setOn(inView(entries)), {
      threshold,
    });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [ref, threshold]);
  return on;
}

/**
 * Moves the container's `.glide` element onto the child marked data-glide={active}.
 * Until measured, the active child paints its own background, so nothing flashes.
 */
export function useGlide(
  ref: RefObject<HTMLElement | null>,
  active: string | null,
) {
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    if (active === null) {
      box.removeAttribute("data-glide-on");
      return;
    }
    const place = () => {
      const el = box.querySelector<HTMLElement>(`[data-glide="${active}"]`);
      if (!el) return;
      box.style.setProperty("--glide-x", `${el.offsetLeft}px`);
      box.style.setProperty("--glide-y", `${el.offsetTop}px`);
      box.style.setProperty("--glide-w", `${el.offsetWidth}px`);
      box.style.setProperty("--glide-h", `${el.offsetHeight}px`);
    };
    if (box.hasAttribute("data-glide-on")) place();
    else {
      // coming from nothing it fades in where it belongs, instead of travelling there
      box.setAttribute("data-glide-still", "");
      place();
      box.getBoundingClientRect();
      box.removeAttribute("data-glide-still");
      box.setAttribute("data-glide-on", "");
    }
    // a short wait, so on load it starts on the right item instead of travelling there
    const ready = window.setTimeout(
      () => box.setAttribute("data-glide-ready", ""),
      150,
    );
    const ro = new ResizeObserver(place);
    ro.observe(box);
    box.querySelectorAll("[data-glide]").forEach((el) => ro.observe(el));
    return () => {
      clearTimeout(ready);
      ro.disconnect();
    };
  }, [ref, active]);
}

/** A panel whose existing glow leans toward the pointer and settles back when it leaves. */
export function Glow({
  as: Tag = "div",
  x,
  y,
  size,
  color,
  base,
  className,
  children,
  id,
}: {
  as?: "div" | "article";
  x: number;
  y: number;
  size: string;
  color: string;
  base: string;
  className?: string;
  children: ReactNode;
  id?: string;
}) {
  const frame = useRef(0);
  const move = (e: PointerEvent<HTMLElement>) => {
    if (e.pointerType !== "mouse") return;
    const el = e.currentTarget;
    const { clientX, clientY } = e;
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      const r = el.getBoundingClientRect();
      el.style.setProperty(
        "--landing-gx",
        `${((clientX - r.left) / r.width) * 100}%`,
      );
      el.style.setProperty(
        "--landing-gy",
        `${((clientY - r.top) / r.height) * 100}%`,
      );
    });
  };
  const leave = (e: PointerEvent<HTMLElement>) => {
    cancelAnimationFrame(frame.current);
    e.currentTarget.style.setProperty("--landing-gx", `${x}%`);
    e.currentTarget.style.setProperty("--landing-gy", `${y}%`);
  };
  return (
    <Tag
      id={id}
      onPointerMove={move}
      onPointerLeave={leave}
      className={`glow ${className ?? ""}`}
      style={{
        "--landing-gx": `${x}%`,
        "--landing-gy": `${y}%`,
        background: `radial-gradient(${size} at var(--landing-gx) var(--landing-gy), ${color}, transparent) ${base}`,
      }}
    >
      {children}
    </Tag>
  );
}

/** True while the stacked card around this element is mostly under the next one (see Stack). */
export function useCovered(ref: RefObject<Element | null>) {
  const [covered, setCovered] = useState(false);
  useEffect(() => {
    const card = ref.current?.closest("[data-card]");
    if (!card) return;
    const read = () => setCovered(card.hasAttribute("data-covered"));
    const watch = new MutationObserver(read);
    watch.observe(card, {
      attributes: true,
      attributeFilter: ["data-covered"],
    });
    read();
    return () => watch.disconnect();
  }, [ref]);
  return covered;
}
