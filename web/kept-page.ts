/**
 * Keeps a page someone opens while Next's router starts or refreshes. Next
 * doesn't learn of a page opened by its hash. When it has started it writes the
 * address it read before, and when it has loaded "/" again, as Clerk asks after
 * a sign-in, it writes "/". Either replaces the address of the page opened
 * since; Back, Forward and links never do. The layout inlines this script, since
 * a link works before any other code. Browsers without the Navigation API can't
 * tell, so there the page is lost.
 */
export const keptPageScript = `(() => {
if (!window.navigation) return;
let page = location.hash;
let started = false;
navigation.addEventListener("currententrychange", (event) => {
  const { pathname, hash } = location;
  const byNext = !!(history.state && history.state.__NA);
  const old = event.navigationType === "replace" && page && hash !== page &&
    (hash ? byNext && !started : pathname === "/");
  started ||= byNext;
  // With the state Next just wrote, so that it takes no notice.
  if (old) history.replaceState(history.state, "", page);
  else page = hash;
});
})();`;

/**
 * Says on the root element when the address names something other than the open
 * findings, which is what the server renders. web/workspace.css then hides the
 * server's page until the browser has put the right one in its place.
 */
export const elsewhereScript = `(() => {
const mark = () => {
  const [name, query] = location.hash.slice(1).split("?");
  const elsewhere = location.hash
    ? !["findings", "feed", "home"].includes(name) ? "page" : /projectId=/.test(query) ? "project" : ""
    : location.pathname.startsWith("/reviews") ? "page" : "";
  if (elsewhere) document.documentElement.dataset.elsewhere = elsewhere;
  else delete document.documentElement.dataset.elsewhere;
};
mark();
// A link can be followed before any other code has started.
addEventListener("hashchange", mark);
addEventListener("popstate", mark);
})();`;
