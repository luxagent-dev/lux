// The browser that the tests of the public site use. Chrome unless LUX_SITE_BROWSER
// says otherwise:
//
//   LUX_SITE_BROWSER=webkit node test/homepage-browser.ts
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import {
  chromium,
  firefox,
  webkit,
  type BrowserContextOptions,
} from "playwright";

type Engine = "chrome" | "firefox" | "webkit";
export const engine = (process.env.LUX_SITE_BROWSER || "chrome") as Engine;
assert(
  ["chrome", "firefox", "webkit"].includes(engine),
  "LUX_SITE_BROWSER must be chrome, firefox or webkit.",
);

/**
 * A machine without a graphics card draws the black hole and the flight behind
 * the headline with its processor, which takes most of its time. A test of
 * something else asks for `still`, and gets the pictures that replace them.
 */
export const launchSiteBrowser = ({ still = false } = {}) =>
  engine === "chrome"
    ? chromium.launch({
        ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
        ...(still ? { args: ["--disable-3d-apis"] } : {}),
      })
    : { firefox, webkit }[engine].launch();

/** Results of the other browsers don't replace Chrome's. */
export const outputFor = (name: string) =>
  `test-results/${name}${engine === "chrome" ? "" : `-${engine}`}`;

/** The two widths tested in Chrome are a common laptop and a phone. The others get a second laptop. */
export const desktop = {
  viewport:
    engine === "chrome"
      ? { width: 1440, height: 900 }
      : { width: 1512, height: 860 },
};
/** Playwright's Firefox has no phone mode, only the size and the touch screen. */
export const phone: BrowserContextOptions & typeof desktop = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  ...(engine === "firefox" ? {} : { isMobile: true }),
};

/** Safari's Tab goes from field to field. With Option it goes to links too. */
export const TAB = engine === "webkit" ? "Alt+Tab" : "Tab";

/**
 * Leads another host name to this computer, which no browser does by itself. The host name stays in
 * the request, so the page is on plain http there.
 */
export async function namedHost() {
  const server = createServer((incoming, outgoing) => {
    const { port, pathname, search } = new URL(incoming.url!);
    const passed = request(
      {
        host: "localhost",
        port,
        path: pathname + search,
        method: incoming.method,
        headers: incoming.headers,
      },
      (answer) => {
        outgoing.writeHead(answer.statusCode!, answer.headers);
        answer.pipe(outgoing);
      },
    );
    passed.on("error", () => outgoing.destroy());
    outgoing.on("close", () => passed.destroy());
    incoming.pipe(passed);
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return {
    proxy: {
      server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      bypass: "localhost",
    },
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
