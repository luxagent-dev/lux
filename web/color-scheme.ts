import { replaceAddress } from "./address.ts";
import { useSyncExternalStore } from "react";
import {
  THEME_CHANGE_EVENT,
  THEME_STORAGE_KEY,
  type ColorScheme,
} from "./theme-script.ts";

const subscribe = (listener: () => void) => {
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-mode"],
  });
  return () => observer.disconnect();
};
const snapshot = (): ColorScheme =>
  document.documentElement.dataset.mode === "dark" ? "dark" : "light";
const serverSnapshot = (): ColorScheme => "light";

// The startup script owns resolution; React observes its resolved mode.
export const useColorScheme = () =>
  useSyncExternalStore(subscribe, snapshot, serverSnapshot);

/** The saved choice, or the system's when none was made. */
export function savedColorScheme(): ColorScheme | "system" {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    /* Without storage the system decides. */
  }
  return "system";
}

export function setColorScheme(
  mode: ColorScheme | "system",
  { updateAddress = true } = {},
) {
  try {
    if (mode === "system") localStorage.removeItem(THEME_STORAGE_KEY);
    else localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    /* A URL choice still works when browser storage is unavailable. */
  }
  if (updateAddress) applyColorScheme(mode);
  window.dispatchEvent(
    new CustomEvent(THEME_CHANGE_EVENT, { detail: { preference: mode } }),
  );
}

// An embedded preview follows its host without changing the saved preference.
export function applyColorScheme(mode: ColorScheme | "system") {
  const url = new URL(location.href);
  if (mode === "system") url.searchParams.delete("mode");
  else url.searchParams.set("mode", mode);
  replaceAddress(url);
  window.dispatchEvent(new PopStateEvent("popstate"));
}
