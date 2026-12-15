import { setLeaveHandler } from "../../web/leave.ts";
import { createDb } from "./demo-store.ts";
import { seed } from "./demo-seed.ts";
import { createServer, DemoError, type Reply } from "./demo-server.ts";
import { screenshotDataUrl, type DemoPage } from "./demo-pages.ts";
import type { Db } from "./demo-store.ts";

// Routes every dashboard request in the demo frame to the in-memory server.
// Requests for /api never reach the network: an unknown route answers 404.

const listeners = new Set<() => void>();
const db = createDb();
const server = createServer(db, () =>
  listeners.forEach((listener) => listener()),
);
seed(db);

// Demo requests still being answered. The dashboard has settled once none
// are left and the page has stopped changing.
let pending = 0;
let answered = 0;

const apiPath = (value: string) => {
  try {
    const url = new URL(value, window.location.href);
    return url.origin === window.location.origin &&
      /^\/api(\/|$)/.test(url.pathname)
      ? url
      : undefined;
  } catch {
    return undefined;
  }
};

async function answer(
  method: string,
  url: URL,
  body: unknown,
): Promise<Response> {
  pending++;
  answered++;
  try {
    return await respond(method, url, body);
  } finally {
    pending--;
  }
}

async function respond(
  method: string,
  url: URL,
  body: unknown,
): Promise<Response> {
  let reply: Reply;
  try {
    reply = await server.handle(method.toUpperCase(), url, body);
  } catch (error) {
    const status = error instanceof DemoError ? error.status : 400;
    const message =
      error instanceof Error && "issues" in error
        ? "Check the highlighted fields."
        : error instanceof Error
          ? error.message
          : "Something went wrong.";
    if (message === "This action isn’t available in the demo.")
      console.warn(`Demo has no answer for ${method} ${url.pathname}`);
    return Response.json({ error: message }, { status });
  }
  if (reply.kind === "svg")
    return new Response(reply.svg, {
      headers: { "Content-Type": "image/svg+xml" },
    });
  const headers: Record<string, string> = {
    "Content-Type": reply.kind === "json" ? "application/json" : reply.type,
  };
  if (reply.filename)
    headers["Content-Disposition"] = `attachment; filename="${reply.filename}"`;
  return new Response(
    reply.kind === "json"
      ? JSON.stringify(reply.body, null, reply.filename ? 2 : 0)
      : reply.body,
    { status: reply.status, headers },
  );
}

function readBody(init?: RequestInit) {
  if (typeof init?.body !== "string") return undefined;
  try {
    return JSON.parse(init.body);
  } catch {
    return undefined;
  }
}

// Screenshots are drawn on request, so an image can show one without a fetch.
function imageFor(value: string) {
  const url = apiPath(value);
  if (!url) return undefined;
  const evidence = url.pathname.match(
    /^\/api\/evidence\/([a-f0-9-]{36})\/screenshot$/,
  );
  const page = evidence
    ? db.evidence.find((item) => item.id === evidence[1])?.page
    : url.pathname === "/api/reviews/media"
      ? url.searchParams.get("page")
      : undefined;
  return page ? screenshotDataUrl(page as DemoPage) : "data:,";
}

let installed = false;
export function installDemo(
  remount: () => void,
  options?: {
    configure?: (db: Db) => void;
    state?: "populated" | "empty" | "loading" | "error";
  },
) {
  if (installed) return { subscribe };
  installed = true;
  options?.configure?.(db);
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const target = input instanceof Request ? input.url : String(input);
    const url = apiPath(target);
    if (!url) return realFetch(input, init);
    if (url.pathname === "/api/state" && options?.state === "error")
      return Response.json(
        { error: "Could not load the workspace. Try again." },
        { status: 503 },
      );
    if (url.pathname === "/api/state" && options?.state === "loading")
      return new Promise<Response>(() => {});
    const method =
      init?.method ?? (input instanceof Request ? input.method : "GET");
    return answer(method, url, readBody(init));
  };
  navigator.sendBeacon = () => true;

  // oxlint-disable-next-line typescript/unbound-method -- The original is kept and always called with `.call`.
  const setAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name: string, value: string) {
    if (this instanceof HTMLImageElement && name === "src") {
      const image = imageFor(value);
      if (image) return setAttribute.call(this, name, image);
    }
    return setAttribute.call(this, name, value);
  };
  const source = Object.getOwnPropertyDescriptor(
    HTMLImageElement.prototype,
    "src",
  )!;
  Object.defineProperty(HTMLImageElement.prototype, "src", {
    ...source,
    set(value: string) {
      source.set!.call(this, imageFor(value) ?? value);
    },
  });

  const go = (value: string) => {
    const url = apiPath(value);
    const next = url && server.connect(url);
    if (!next) return;
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${next.search}${next.hash ? `#${next.hash}` : ""}`,
    );
    remount();
  };
  setLeaveHandler(go);

  // Links to the API become downloads or new tabs made from the demo's answer.
  document.addEventListener(
    "click",
    (event) => {
      const link = (event.target as Element | null)?.closest?.("a[href]");
      if (!(link instanceof HTMLAnchorElement)) return;
      const url = apiPath(link.getAttribute("href") ?? "");
      if (!url) return;
      event.preventDefault();
      event.stopPropagation();
      if (url.pathname.startsWith("/api/integrations/")) return go(url.href);
      void open(url, link.hasAttribute("download"));
    },
    true,
  );
  return { subscribe };
}

async function open(url: URL, download: boolean) {
  const response = await answer("GET", url, undefined);
  const disposition = response.headers.get("Content-Disposition");
  const blob = await response.blob();
  const href = URL.createObjectURL(blob);
  const filename = disposition?.match(/filename="([^"]+)"/)?.[1];
  if (filename || download) {
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.download = filename ?? "lux-demo.json";
    anchor.click();
  } else window.open(href, "_blank", "noopener");
  window.setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

export const demoClock = () => server.clock();

// Calls settled once, after the first answered request, when no request is
// pending, every image is decoded, and the page has not changed for three
// frames. Chrome draws a decoded image a frame later, so the copy waits too.
export function whenSettled(settled: () => void) {
  let quiet = 0;
  const observer = new MutationObserver(() => (quiet = 0));
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  const check = () => {
    quiet = answered && !pending ? quiet + 1 : 0;
    if (quiet < 3) return requestAnimationFrame(check);
    const images = Array.from(document.images, (image) =>
      image.decode().catch(() => undefined),
    );
    void Promise.all(images).then(() => {
      if (quiet < 3) return requestAnimationFrame(check);
      observer.disconnect();
      requestAnimationFrame(() => requestAnimationFrame(settled));
    });
  };
  requestAnimationFrame(check);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
