// Follow the system color scheme before the first paint. The layout inlines
// this script in <head> so the page never flashes the wrong theme and the first
// paint does not wait for a separate request.
// Brand pages pin their own scheme with data-mode on their root element.
// A page in a frame can pin its scheme with ?mode=dark or ?mode=light.
export const themeScript = `(() => {
const darkScheme = matchMedia("(prefers-color-scheme: dark)");
const pinned = new URLSearchParams(location.search).get("mode");
const applyScheme = () => {
  document.documentElement.dataset.mode =
    pinned === "dark" || pinned === "light"
      ? pinned
      : darkScheme.matches
        ? "dark"
        : "light";
};
applyScheme();
darkScheme.addEventListener("change", applyScheme);
})();`;
