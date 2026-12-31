import { useEffect } from "react";

// A settings picker changes the route without following a link.
export function canSwitchSettings() {
  return (
    !!window.navigation ||
    window.dispatchEvent(new Event("lux-switch-settings", { cancelable: true }))
  );
}

export function useUnsavedChanges(
  dirty: boolean,
  staysOnPage?: (url: URL) => boolean,
) {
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
        target.url === location.href ||
        staysOnPage?.(new URL(target.url))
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
        staysOnPage?.(new URL(link.href)) ||
        link.origin !== location.origin
      )
        return;
      if (!confirm("Discard unsaved changes?")) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const switchSettings = (event: Event) => {
      if (!confirm("Discard unsaved changes?")) event.preventDefault();
    };
    if (!window.navigation) {
      document.addEventListener("click", follow, true);
      window.addEventListener("lux-switch-settings", switchSettings);
    }
    window.addEventListener("beforeunload", leave);
    window.navigation?.addEventListener("navigate", protect);
    return () => {
      document.removeEventListener("click", follow, true);
      window.removeEventListener("lux-switch-settings", switchSettings);
      window.removeEventListener("beforeunload", leave);
      window.navigation?.removeEventListener("navigate", protect);
    };
  }, [dirty, staysOnPage]);
}
