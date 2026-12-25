import { useEffect, useLayoutEffect, useRef } from "react";

/** How long a page that is still filling in may take to reach the place. */
const PATIENCE = 1500;

/** The server's name for the homepage never shows in the address. */
const address = (path: string) => (path === "/signed-out" ? "/" : path);

/**
 * Back and Forward return to the place the visitor left, as they do between separate pages.
 *
 * The browser puts the place back as soon as the address changes, while the page being left is
 * still on screen. If that page is shorter, the browser stops at its end. So each history entry
 * remembers its own place, and gets it back once its page is drawn.
 */
export function useKeptPlace(path: string) {
  /** The address has changed, and its page is not on screen yet. */
  const waiting = useRef<{ top?: number } | null>(null);
  const shown = useRef(path);
  const stop = useRef(() => {});

  const settle = () => {
    const place = waiting.current;
    if (!place || address(shown.current) !== location.pathname) return;
    waiting.current = null;
    const { top } = place;
    if (top === undefined) return;
    const end = performance.now() + PATIENCE;
    let frame = 0;
    const go = () => {
      scrollTo({ top, behavior: "instant" });
      if (Math.abs(scrollY - top) > 1 && performance.now() < end)
        frame = requestAnimationFrame(go);
    };
    stop.current = () => cancelAnimationFrame(frame);
    go();
  };

  useLayoutEffect(() => {
    if (shown.current === path) return;
    shown.current = path;
    settle();
  }, [path]);

  useEffect(() => {
    let timer = 0;
    const save = () => {
      clearTimeout(timer);
      if (waiting.current || history.state?.luxTop === scrollY) return;
      history.replaceState({ ...history.state, luxTop: scrollY }, "");
    };
    const onScroll = () => {
      clearTimeout(timer);
      timer = window.setTimeout(save, 100);
    };
    const onPop = ({ state }: PopStateEvent) => {
      stop.current();
      // Between two sections of one page the browser does this well.
      if (!waiting.current && address(shown.current) === location.pathname)
        return;
      waiting.current = { top: state?.luxTop };
      settle();
    };
    const onHand = () => stop.current();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("popstate", onPop);
    // The place has to be saved before a link leads away.
    window.addEventListener("click", save, { capture: true });
    // Never pull against the visitor.
    window.addEventListener("wheel", onHand, { passive: true });
    window.addEventListener("touchstart", onHand, { passive: true });
    window.addEventListener("keydown", onHand);
    return () => {
      clearTimeout(timer);
      stop.current();
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("click", save, { capture: true });
      window.removeEventListener("wheel", onHand);
      window.removeEventListener("touchstart", onHand);
      window.removeEventListener("keydown", onHand);
    };
  }, []);
}
