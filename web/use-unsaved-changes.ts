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
    window.addEventListener("beforeunload", leave);
    window.navigation?.addEventListener("navigate", protect);
    return () => {
      window.removeEventListener("beforeunload", leave);
      window.navigation?.removeEventListener("navigate", protect);
    };
  }, [dirty]);
}
