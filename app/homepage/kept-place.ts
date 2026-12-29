import { useLayoutEffect } from "react";

// The browser restores the position before Next replaces the old page. A short
// page like Support can only scroll partway back down the homepage.
const places = new WeakMap<NavigationHistoryEntry, number>();

function entry() {
  return (
    window as Window & {
      navigation?: { currentEntry: NavigationHistoryEntry | null };
    }
  ).navigation?.currentEntry;
}

// Firefox lets a smooth scroll run on into the next page unless the position changes.
export function holdStill() {
  const top = scrollY;
  scrollTo({ top: top ? top - 1 : 1, behavior: "instant" });
  scrollTo({ top, behavior: "instant" });
}

export function useKeptPlace(path: string) {
  useLayoutEffect(() => {
    const address = path === "/signed-out" ? "/" : path;
    const current = entry();
    const top = current && places.get(current);
    if (top !== undefined && location.pathname === address)
      scrollTo({ top, behavior: "instant" });

    // A native section link makes an entry with no state. Next ignores that
    // entry on Back, leaving the page after it on screen.
    const page = history.state;
    const onPop = (event: PopStateEvent) => {
      if (location.pathname !== address) holdStill();
      else if (!event.state && page) history.replaceState(page, "");
    };
    const save = () => {
      const item = entry();
      if (item && location.pathname === address) places.set(item, scrollY);
    };
    window.addEventListener("popstate", onPop);
    window.addEventListener("scroll", save, { passive: true });
    window.addEventListener("click", save, { capture: true });
    return () => {
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("scroll", save);
      window.removeEventListener("click", save, { capture: true });
    };
  }, [path]);
}
