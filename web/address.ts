/**
 * Changes the address without telling Next. Next replaces these functions on
 * `window.history` and writes the address again once its router has updated.
 * By then someone may have chosen another page, and would be taken back.
 *
 * The state is always null: Next ignores such an entry on Back, but reloads the
 * page for any other state it did not write. All of this is safe only while no
 * dashboard page uses Next's own links or router.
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
