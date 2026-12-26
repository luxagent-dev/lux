/**
 * Changes the address without telling Next. Next replaces these functions on
 * `window.history` and writes the address again once its router has updated.
 * By then someone may have chosen another page, and would be taken back.
 *
 * The state is always null: Next ignores such an entry on Back, but reloads the
 * page for any other state it did not write.
 */
const write =
  (name: "pushState" | "replaceState") =>
  (url: string | URL): void =>
    History.prototype[name].call(window.history, null, "", url);

export const pushAddress = write("pushState");
export const replaceAddress = write("replaceState");
