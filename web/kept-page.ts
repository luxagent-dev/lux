import { otherPageHash } from "./model.ts";

// Next can finish a refresh or a history traversal after another dashboard
// link has already opened. Preserve the live address on its bookkeeping writes.
// A browser traversal changes location itself and never calls replaceState.
export const keptPageScript = `(() => {
// The server can show the loading frame before React handles shortcuts.
// A hash survives the router starting and Search sets its path once loaded.
// Hydration can stop the key at the document before it bubbles.
let typed;
window.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.keyCode === 229 || event.metaKey || event.ctrlKey ||
      event.altKey || event.isComposing || !document.querySelector(".lux-workspace main.app-main[aria-busy=true]") ||
      event.target.closest?.("input, textarea, select, [contenteditable], [role=combobox]") ||
      document.querySelector("[role=dialog], [role=alertdialog], [role=menu], [role=listbox]")) return;
  if (event.key !== "/") {
    if (typed === undefined || event.target !== document.body || !/^[a-z0-9]$/i.test(event.key) ||
        location.hash !== (typed ? "#search?q=" + typed : "#search")) return;
    typed = (typed + event.key).slice(0, 200);
    History.prototype.replaceState.call(history, null, "", "#search?q=" + typed);
  } else if (!/^#search(?:[?]|$)/.test(location.hash)) {
    typed = "";
    location.hash = "search";
  }
  event.preventDefault();
}, true);
const dashboard = path => path === "/" || path === "/search" || path === "/reviews" || path.startsWith("/reviews/") || /^\\/[a-z0-9-]+\\/(?:finding|findings|agent|agents|project|run|runs|review|reviews|check|checks|usage|settings|search)(?:\\/|$)/.test(path);
const stale = (state, from, to) => state?.__NA && from.href !== to.href &&
  dashboard(from.pathname) && dashboard(to.pathname) && document.querySelector(".lux-workspace");
if (window.navigation) {
  // Keep the entry’s state too. Giving a dashboard link the router tree of
  // a late refresh makes Next reopen that tree on Back, over the live list.
  let page = new URL(location.href);
  let state = history.state;
  navigation.addEventListener("currententrychange", event => {
    if (event.navigationType === "replace" && stale(history.state, page, location))
      History.prototype.replaceState.call(history, state, "", page);
    else {
      page = new URL(location.href);
      state = history.state;
    }
  });
} else {
  history.replaceState = (state, title, url) => {
    if (url && stale(state, location, new URL(url, location.href))) return;
    History.prototype.replaceState.call(history, state, title, url);
  };
}
})();`;

/**
 * Says on the root element when the address names something other than the open
 * findings, which is what the server renders and an unknown name opens.
 * web/workspace.css then hides the server's page until the browser has put the
 * right one in its place.
 */
export const elsewhereScript = `(() => {
const mark = () => {
  const { hash, pathname } = location;
  const section = pathname.split("/")[2];
  const elsewhere = ${otherPageHash}.test(hash) || (!hash && (pathname.startsWith("/reviews") || pathname === "/search" || /^(agents?|runs?|reviews?|checks?|usage|settings|finding|search)$/.test(section)))
    ? "page" : !hash && section==="project" ? "project" : /^#(findings|feed)\\?.*projectId=/.test(hash) ? "project" : "";
  if (elsewhere) document.documentElement.dataset.elsewhere = elsewhere;
  else delete document.documentElement.dataset.elsewhere;
};
mark();
// A link can be followed before any other code has started.
addEventListener("hashchange", mark);
addEventListener("popstate", mark);
// Keep the hash when retrying before the dashboard can handle a click.
addEventListener("click", event => {
  if (event.defaultPrevented || event.button !== 0 || event.ctrlKey ||
      event.metaKey || event.shiftKey || event.altKey) return;
  if (!(event.target instanceof Element && event.target.closest("[data-startup-reload]"))) return;
  event.preventDefault();
  event.stopPropagation();
  location.reload();
}, true);
})();`;
