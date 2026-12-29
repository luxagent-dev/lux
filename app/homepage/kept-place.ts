import { useLayoutEffect } from "react";

// The browser restores the position before Next replaces the old page. A short
// page like Support can only scroll partway back down the homepage.
const places = new Map<string, number>();
const entry = () =>
  (window as { navigation?: { currentEntry: NavigationHistoryEntry | null } })
    .navigation?.currentEntry?.key;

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

export function useKeptPlace(path: string) {
  useLayoutEffect(() => {
    const address = path === "/signed-out" ? "/" : path;
    const current = entry();
    const top = current ? places.get(current) : undefined;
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
    window.addEventListener("scrollend", afterScroll);
    window.addEventListener("popstate", onPop);
    window.addEventListener("scroll", save, { passive: true });
    window.addEventListener("click", save, { capture: true });
    return () => {
      window.removeEventListener("scrollend", afterScroll);
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("scroll", save);
      window.removeEventListener("click", save, { capture: true });
    };
  }, [path]);
}
