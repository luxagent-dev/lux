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

  /** When a link was pressed that leads to another page, until that page is drawn. */
  const pressed = useRef(-Infinity);

  useLayoutEffect(() => {
    shown.current = path;
    pressed.current = -Infinity;
    const fresh = !started;
    started = true;
    // The browser puts the place of a page it loads back by itself, but Firefox takes the place of
    // the wrong step when a visitor goes back several steps over another site.
    if (fresh && !cameBack()) return;
    if (!drawn()) return;
    const top = history.state?.top;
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
      if (history.state?.top === scrollY) return;
      // Safari allows 100 changes in ten seconds, and Next.js fails without one for its next link.
      const now = performance.now();
      saves = saves.filter((at) => now - at < 10_000);
      if (saves.length >= 80) {
        timer = window.setTimeout(save, 1000);
        return;
      }
      saves.push(now);
      try {
        history.replaceState({ ...page.current, top: scrollY }, "");
      } catch {
        // Safari refuses many changes in a row. The browser's own place is still there.
      }
    };
    const onClick = (event: MouseEvent) => {
      const link = (event.target as Element).closest?.("a");
      // A link that opens in another tab leaves this page as it is.
      const here =
        link?.target !== "_blank" &&
        !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);
      if (link && here && !link.getAttribute("href")?.startsWith("#"))
        pressed.current = performance.now();
      save();
    };
    const onScroll = () => {
      clearTimeout(timer);
      // A scroll that is still running goes on after a link is pressed. On a slow computer it goes
      // on for as long as the next page takes.
      if (performance.now() - pressed.current < 5000) save();
      // Saving less often after many saves leaves room for the save when a link is pressed.
      else timer = window.setTimeout(save, saves.length < 20 ? 100 : 500);
    };
    const onPop = () => {
      clearTimeout(timer);
      if (!drawn()) holdStill();
      else if (!history.state) save();
    };
    // Saving here would replace the place the browser is about to put back.
    if (history.state?.__NA) page.current = history.state;
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("click", onClick, { capture: true });
    window.addEventListener("popstate", onPop);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("click", onClick, { capture: true });
      window.removeEventListener("popstate", onPop);
    };
  }, []);
}
