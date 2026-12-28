"use client";

import { usePathname, useRouter } from "next/navigation";
import { useCallback, useSyncExternalStore, type MouseEvent } from "react";

// The heading the reader is at. The outline and the sidebar both show it.
let active = "";
/** A heading someone chose stays marked until they scroll themselves. */
let chosen = "";
const listeners = new Set<() => void>();
function mark(id: string) {
  if (id === active) return;
  active = id;
  listeners.forEach((tell) => tell());
}
export const useActiveHeading = () =>
  useSyncExternalStore(
    (tell) => {
      listeners.add(tell);
      return () => listeners.delete(tell);
    },
    () => active,
    () => "",
  );

export const PANE = "pane";
const pane = () => document.getElementById(PANE)!;
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export const letGo = () => {
  chosen = "";
};

/** Marks the last heading that has reached the top of the pane. */
export function follow(ids: string[]) {
  if (chosen && ids.includes(chosen)) return mark(chosen);
  const box = pane();
  const line = box.getBoundingClientRect().top + 96;
  const end =
    box.scrollHeight > box.clientHeight + 8 &&
    box.scrollTop + box.clientHeight >= box.scrollHeight - 8;
  const passed = ids.filter((id) => {
    const heading = document.getElementById(id);
    return heading && heading.getBoundingClientRect().top <= line;
  });
  mark((end ? ids.at(-1) : (passed.at(-1) ?? ids[0])) ?? "");
}

export function jump(id: string, smooth = true) {
  const heading = document.getElementById(id);
  if (!heading) return;
  chosen = id;
  mark(id);
  heading.scrollIntoView({
    behavior: smooth && !calm() ? "smooth" : "instant",
    block: "start",
  });
}
const toTop = () =>
  pane().scrollTo({ top: 0, behavior: calm() ? "instant" : "smooth" });

/** Opens an address of the docs. A part of the open page scrolls into view. */
export function useGo() {
  const router = useRouter();
  const path = usePathname();
  return useCallback(
    (url: string) => {
      const [to = "", id] = url.split("#");
      if (to && to !== path) return router.push(url);
      if (location.hash !== (id ? `#${id}` : ""))
        history.pushState(null, "", id ? `#${id}` : path);
      if (id) jump(decodeURIComponent(id));
      else {
        letGo();
        toTop();
      }
    },
    [path, router],
  );
}

/** True for a click that opens the link here, not in a new tab. */
export const isPlain = (event: MouseEvent) =>
  event.button === 0 &&
  !event.metaKey &&
  !event.ctrlKey &&
  !event.shiftKey &&
  !event.altKey;
