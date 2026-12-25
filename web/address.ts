/**
 * Changes the address without telling Next. Next replaces these functions on
 * `window.history` and writes the address again once its router has updated.
 * By then someone may have chosen another page, and would be taken back.
 *
 * The state is always null: Next ignores such an entry on Back, but reloads the
 * page for any other state it did not write.
 *
 * This is safe only in a page that Next's router never leaves or refreshes.
 * Signing in arrives through that router, so app/account-history.tsx loads the
 * dashboard afresh. A lint rule keeps Next's links and router out of the rest.
 */
const write =
  (name: "pushState" | "replaceState") =>
  (url: string | URL): void =>
    History.prototype[name].call(window.history, null, "", url);

export const pushAddress = write("pushState");
export const replaceAddress = write("replaceState");

/**
 * Tells one page in the browser's history from another, also after a reload.
 * Browsers without the Navigation API tell them apart by address.
 */
export const historyPage = () =>
  (window as { navigation?: { currentEntry?: { key: string } | null } })
    .navigation?.currentEntry?.key ?? window.location.hash;
