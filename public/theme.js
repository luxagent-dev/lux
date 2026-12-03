// Follow the system color scheme before the first paint. This runs as a
// classic blocking script so the page never flashes the wrong theme.
// Brand pages pin their own scheme with data-mode on their root element.
const darkScheme = matchMedia("(prefers-color-scheme: dark)");
const applyScheme = () => {
  document.documentElement.dataset.mode = darkScheme.matches ? "dark" : "light";
};
applyScheme();
darkScheme.addEventListener("change", applyScheme);
