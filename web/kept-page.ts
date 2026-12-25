import { useEffect } from "react";

/**
 * Keeps the page someone opens right after signing in. Next's router doesn't
 * learn of a page opened by its hash. When it finishes loading "/" again, as
 * Clerk asks after a sign-in, it writes "/" over that page's address. That
 * write replaces an address; Back, Forward and links never do. Browsers without
 * the Navigation API can't tell, so there the address is lost as before.
 */
export function useKeptPage() {
  useEffect(() => {
    const { navigation } = window as { navigation?: EventTarget };
    if (!navigation) return;
    let page = window.location.hash;
    const changed = (event: Event) => {
      const { pathname, hash } = window.location;
      const { navigationType } = event as Event & { navigationType?: string };
      if (page && navigationType === "replace" && pathname === "/" && !hash)
        // With the state Next just wrote, so that it takes no notice.
        window.history.replaceState(window.history.state, "", page);
      else page = hash;
    };
    navigation.addEventListener("currententrychange", changed);
    return () => navigation.removeEventListener("currententrychange", changed);
  }, []);
}
