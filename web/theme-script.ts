export type ColorScheme = "light" | "dark";
export const THEME_STORAGE_KEY = "lux.theme";
export const THEME_CHANGE_EVENT = "lux-theme-change";

// Resolve an explicit URL, saved choice, or system scheme before first paint.
// The layout inlines this script in <head> so the first paint does not wait
// for a separate request or flash the wrong theme.
// Brand pages pin their own scheme with data-mode on their root element.
// A page in a frame can pin its scheme with ?mode=dark or ?mode=light.
export const themeScript = `(() => {
const darkScheme = matchMedia("(prefers-color-scheme: dark)");
const applyScheme = () => {
  const pinned = new URLSearchParams(location.search).get("mode");
  let saved;
  try { saved = localStorage.getItem("${THEME_STORAGE_KEY}"); } catch {}
  document.documentElement.dataset.mode =
    pinned === "dark" || pinned === "light"
      ? pinned
      : saved === "dark" || saved === "light"
        ? saved
        : darkScheme.matches ? "dark" : "light";
};
applyScheme();
darkScheme.addEventListener("change", applyScheme);
addEventListener("popstate", applyScheme);
addEventListener("${THEME_CHANGE_EVENT}", applyScheme);
addEventListener("storage", (event) => {
  if (event.key === "${THEME_STORAGE_KEY}" || event.key === null) applyScheme();
});
})();`;
