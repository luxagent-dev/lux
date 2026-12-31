"use client";

import { useLayoutEffect, useSyncExternalStore, type RefObject } from "react";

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
