import { useLayoutEffect } from "react";

// Chrome can drop a smooth scroll while it is still painting a jump. Let the
// browser go straight to the section until it has drawn the new position.
let painted = 0;
function afterScroll() {
  const top = scrollY;
  requestAnimationFrame(() => requestAnimationFrame(() => (painted = top)));
}

export function smoothSectionLink() {
  const root = document.documentElement;
  root.toggleAttribute("data-smooth", painted === scrollY);
  // Only the link should scroll smoothly. Focus and Back can follow at once.
  requestAnimationFrame(() => root.removeAttribute("data-smooth"));
}

// Firefox lets a smooth scroll run on into the next page unless the position changes.
export function holdStill() {
  const top = scrollY;
  scrollTo({ top: top ? top - 1 : 1, behavior: "instant" });
  scrollTo({ top, behavior: "instant" });
}

// A link can take time to open. Keep following the scroll until the page
// changes, without writing to history on every frame.
const moving = new Map<number, number>();

let started = false;

/** The browser loaded this page for Back or Forward. */
function cameBack() {
  try {
    const [load] = performance.getEntriesByType("navigation");
    return (load as PerformanceNavigationTiming).type === "back_forward";
  } catch {
    // Some privacy tools hide this. The page must still open.
    return false;
  }
}

export function useKeptPlace(path: string) {
  useLayoutEffect(() => {
    const address = path === "/signed-out" ? "/" : path;
    const here = () => location.pathname === address;
    const page = history.state;
    // Next can replace an early link's address on its first render. The
    // browser still marks the section it followed. Keep that same entry.
    if (!started && here()) {
      const id = document.querySelector(":target")?.id;
      if (id && location.hash !== `#${id}`)
        history.replaceState(page, "", `#${id}`);
    }
    // The browser can only scroll to the end of the shorter page until
    // Next has drawn this one.
    const top = moving.get(page?.place) ?? page?.top;
    // On reload the browser may have restored the page before we could
    // hear a scroll. Only wait for a new paint when we move it ourselves.
    if (typeof top === "number" && here() && (started || cameBack())) {
      scrollTo({ top, behavior: "instant" });
      afterScroll();
    } else painted = scrollY;

    // Chrome can carry the last frame of a smooth scroll onto the next
    // page. Keep the position Next chooses after its layout effects.
    let frame = 0;
    if (started)
      queueMicrotask(() => {
        const start = scrollY;
        frame = requestAnimationFrame(() =>
          scrollTo({ top: start, behavior: "instant" }),
        );
      });
    started = true;

    let timer = 0;
    const save = () => {
      clearTimeout(timer);
      if (!here()) return;
      const state = history.state;
      moving.delete(state?.place);
      if (state?.top === scrollY || (!state && !page)) return;
      try {
        history.replaceState(
          {
            ...(state ?? page),
            place: state?.place ?? Math.random(),
            top: scrollY,
          },
          "",
        );
      } catch {
        // Safari can refuse a burst of history writes. Let the link open.
      }
    };
    const onClick = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest("a")) save();
    };
    const onScroll = () => {
      if (!here()) return;
      afterScroll();
      const place = history.state?.place;
      if (place !== undefined) moving.set(place, scrollY);
      clearTimeout(timer);
      timer = window.setTimeout(save, 200);
    };
    const onPop = (event: PopStateEvent) => {
      clearTimeout(timer);
      if (!here()) holdStill();
      // A native section entry needs the page data Next uses on Back.
      else if (!event.state) save();
    };
    window.addEventListener("popstate", onPop);
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("click", onClick, { capture: true });
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("click", onClick, { capture: true });
    };
  }, [path]);
}
