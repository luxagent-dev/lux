import { useEffect, useLayoutEffect, useRef } from "react";

/** The server's name for the homepage never shows in the address. */
const address = (path: string) => (path === "/signed-out" ? "/" : path);

/**
 * A scroll that is still running would go on in the next page. Firefox stops one only for a
 * scroll that moves.
 */
export function holdStill() {
  document.documentElement.removeAttribute("data-smooth");
  const top = scrollY;
  scrollTo({ top: top ? top - 1 : 1, behavior: "instant" });
  scrollTo({ top, behavior: "instant" });
}

/** The page the server sent is on screen. */
let started = false;

/**
 * Where each history entry was last seen, by the number it carries. Unlike the browser's history,
 * this may change with every frame of a scroll. It lasts as long as the document.
 */
const places = new Map<number, number>();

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

/**
 * Back and Forward return to the place the visitor left, as they do between separate pages.
 *
 * The browser puts the place back while the page being left is still on screen, and stops at the
 * end of that page if it is shorter. So each history entry carries its place, and it is put back
 * again once the page is drawn. Reloads and returns from other sites are the browser's alone.
 */
export function useKeptPlace(path: string) {
  const shown = useRef(path);
  /** What Next.js needs to draw this page. A link to a section makes an entry without it. */
  const page = useRef<object | null>(null);
  /** False from Back or Forward until its page is drawn. */
  const drawn = () => address(shown.current) === location.pathname;

  useLayoutEffect(() => {
    shown.current = path;
    const fresh = !started;
    started = true;
    // The browser puts the place of a page it loads back by itself, but Firefox takes the place of
    // the wrong step when a visitor goes back several steps over another site.
    if (fresh && !cameBack()) return;
    if (!drawn()) return;
    const top = places.get(history.state?.place) ?? history.state?.top;
    if (typeof top === "number") scrollTo({ top, behavior: "instant" });
    // Chrome adds the last frame of a smooth scroll to the place this page starts at. Next.js
    // sets that place right after this.
    let frame = 0;
    queueMicrotask(() => {
      const place = scrollY;
      frame = requestAnimationFrame(() =>
        scrollTo({ top: place, behavior: "instant" }),
      );
    });
    return () => cancelAnimationFrame(frame);
  }, [path]);

  useEffect(() => {
    let timer = 0;
    let saves: number[] = [];
    const save = () => {
      clearTimeout(timer);
      if (!drawn()) return;
      if (history.state?.__NA) page.current = history.state;
      else if (!page.current) return;
      // A link to a section makes an entry that has no number yet.
      const place: number = history.state?.place ?? Math.random();
      places.set(place, scrollY);
      if (history.state?.place && history.state.top === scrollY) return;
      // Safari allows 100 changes in ten seconds, and Next.js fails without one for its next link.
      const now = performance.now();
      saves = saves.filter((at) => now - at < 10_000);
      if (saves.length >= 80) {
        timer = window.setTimeout(save, 1000);
        return;
      }
      saves.push(now);
      try {
        history.replaceState({ ...page.current, place, top: scrollY }, "");
      } catch {
        // Safari refuses many changes in a row. The browser's own place is still there.
      }
    };
    const onScroll = () => {
      // The next page can arrive at any moment after a link is pressed, and the scroll goes on
      // until then. The press gave this entry its number.
      if (drawn() && history.state?.place)
        places.set(history.state.place, scrollY);
      // The browser's history changes only once the scroll rests. It is for a page that loads
      // again. Saving less often after many saves leaves room for the save when a link is pressed.
      clearTimeout(timer);
      timer = window.setTimeout(save, saves.length < 20 ? 100 : 500);
    };
    const onPop = () => {
      clearTimeout(timer);
      if (!drawn()) holdStill();
      else if (!history.state) save();
    };
    // Saving here would replace the place the browser is about to put back.
    if (history.state?.__NA) page.current = history.state;
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("click", save, { capture: true });
    window.addEventListener("popstate", onPop);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("click", save, { capture: true });
      window.removeEventListener("popstate", onPop);
    };
  }, []);
}
