"use client";

import styles from "./homepage.module.css";

// A static copy of the demo's first screen, shown over the demo frame until
// the dashboard reports the same screen drawn. scripts/demo-snapshot.ts saves
// it. Only the server render carries the copy: the browser already has it in
// the HTML, so it is not sent again in the page's code or data. Without the
// file the demo shows as before, with no copy.
let snapshot: string | undefined;
function readSnapshot() {
  if (typeof window !== "undefined") return undefined;
  try {
    snapshot ??= (
      process as unknown as {
        getBuiltinModule: (name: "fs") => typeof import("node:fs");
      }
    )
      .getBuiltinModule("fs")
      .readFileSync(`${process.cwd()}/app/demo/demo-snapshot.html`, "utf8");
  } catch {
    snapshot = "";
  }
  return snapshot;
}

// The copy formats dates for the visitor as it opens. A browser's first date
// format loads its locale data, about 15 ms on a slow phone, so this does it
// while the copy is still downloading.
const warm = `new Date().toLocaleDateString(undefined, { month: "short" });`;

// Hides the copy once the demo reports the same screen drawn.
const reveal = `(() => {
const cover = document.currentScript.previousElementSibling.previousElementSibling;
const show = () => (cover.hidden = true);
addEventListener("message", (event) => {
  if (event.origin === location.origin && event.data === "lux-demo-settled") show();
});
setTimeout(show, 30000);
})();`;

// The demo frame and the copy over it.
export default function DemoFrames({ src }: { src: string }) {
  const copy = readSnapshot();
  return (
    <>
      <script
        dangerouslySetInnerHTML={{ __html: warm }}
        suppressHydrationWarning
      />
      <iframe
        className={styles.demoCover}
        srcDoc={copy || undefined}
        hidden={copy === ""}
        title="Lux demo workspace preview"
        aria-hidden="true"
        tabIndex={-1}
        inert
        suppressHydrationWarning
      />
      <iframe
        className={styles.demoFrame}
        src={src}
        title="Lux demo workspace"
        loading="lazy"
      />
      <script
        dangerouslySetInnerHTML={{ __html: reveal }}
        suppressHydrationWarning
      />
    </>
  );
}
