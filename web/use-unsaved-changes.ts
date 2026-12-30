import { useEffect } from "react";

export function useUnsavedChanges(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const leave = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    const protect = (event: Event) => {
      if (!("destination" in event)) return;
      const target = event.destination as {
        sameDocument: boolean;
        url: string;
      };
      if (
        !event.cancelable ||
        !target.sameDocument ||
        target.url === location.href
      )
        return;
      if (!confirm("Discard unsaved changes?")) event.preventDefault();
    };
    // Older browsers have no navigate event for in-app links.
    const follow = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        !(event.target instanceof Element)
      )
        return;
      const link = event.target.closest<HTMLAnchorElement>(
        "a[href]:not([download])",
      );
      if (
        !link ||
        (link.target && link.target !== "_self") ||
        link.href === location.href ||
        link.origin !== location.origin
      )
        return;
      if (!confirm("Discard unsaved changes?")) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    if (!window.navigation) document.addEventListener("click", follow, true);
    window.addEventListener("beforeunload", leave);
    window.navigation?.addEventListener("navigate", protect);
    return () => {
      document.removeEventListener("click", follow, true);
      window.removeEventListener("beforeunload", leave);
      window.navigation?.removeEventListener("navigate", protect);
    };
  }, [dirty]);
}
