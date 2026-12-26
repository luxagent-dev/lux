import { otherPageHash } from "./model.ts";

/**
 * Keeps a page someone opens while Next's router starts or refreshes. Next
 * doesn't learn of a page opened by its hash. When it has started it writes the
 * address it read before, and when it has loaded "/" again, as Clerk asks after
 * a sign-in, it writes "/". Either replaces the address of the page opened
 * since; Back, Forward and links never do. The layout inlines this script, since
 * a link works before any other code. It acts only in the dashboard: on a public
 * page the hash is a section, and leaving that for "/" is no mistake. Browsers
 * without the Navigation API can't tell, so there the page is lost.
 */
export const keptPageScript = `(() => {
// The server can show the loading frame before React handles shortcuts.
// A hash survives the router starting and Search sets its path once loaded.
document.addEventListener("keydown", (event) => {
  if (event.key !== "/" || event.defaultPrevented || event.metaKey || event.ctrlKey ||
      event.altKey || event.isComposing || !document.querySelector(".lux-workspace main.app-main[aria-busy=true]") ||
      event.target.closest?.("input, textarea, select, [contenteditable], [role=combobox]") ||
      document.querySelector("[role=dialog], [role=alertdialog], [role=menu], [role=listbox]")) return;
  event.preventDefault();
  if (!/^#search(?:[?]|$)/.test(location.hash)) location.hash = "search";
});
if (!window.navigation) return;
let page = location.hash;
let path = location.pathname;
let started = false;
navigation.addEventListener("currententrychange", (event) => {
  const { pathname, hash } = location;
  const byNext = !!(history.state && history.state.__NA);
  const old = event.navigationType === "replace" && page && hash !== page &&
    path === pathname && document.querySelector(".lux-workspace") &&
    (hash ? byNext && !started : pathname === "/");
  started ||= byNext;
  // With the state Next just wrote, so that it takes no notice.
  if (old) history.replaceState(history.state, "", page);
  else [page, path] = [hash, pathname];
});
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
  const elsewhere = ${otherPageHash}.test(hash) || (!hash && (pathname.startsWith("/reviews") || pathname === "/search"))
    ? "page" : /^#(findings|feed)\\?.*projectId=/.test(hash) ? "project" : "";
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
