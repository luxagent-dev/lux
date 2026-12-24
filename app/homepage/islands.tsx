"use client";

import { useEffect, useRef, useState, type ComponentType } from "react";

/*
 * The demos below the fold. The server renders them in full, so the page is complete without
 * scripts. In the browser that markup is left alone, and the code that makes a demo interactive
 * is only fetched when it is about to scroll into view; the live version then takes its place.
 */

function island<P extends object>(
  onServer: () => ComponentType<P>,
  load: () => Promise<ComponentType<P>>,
) {
  const Static = typeof window === "undefined" ? onServer() : null;

  return function Island(props: P) {
    const box = useRef<HTMLDivElement>(null);
    const [Live, setLive] = useState<ComponentType<P> | null>(null);

    useEffect(() => {
      if (!box.current) return;
      const io = new IntersectionObserver(
        ([e]) => {
          if (!e!.isIntersecting) return;
          io.disconnect();
          void load().then((component) => setLive(() => component));
        },
        { rootMargin: "800px 0px" },
      );
      io.observe(box.current);
      return () => io.disconnect();
    }, []);

    if (Static)
      return (
        <div className="w-full">
          <Static {...props} />
        </div>
      );
    if (Live)
      return (
        <div key="live" className="w-full">
          <Live {...props} />
        </div>
      );
    // While hydrating, React keeps whatever the server put inside this element.
    return (
      <div
        key="static"
        ref={box}
        className="w-full"
        suppressHydrationWarning
        dangerouslySetInnerHTML={{ __html: "" }}
      />
    );
  };
}

/* The require calls are dropped from the browser bundle, where Static is null. */
export const ConsoleDemo = island(
  () =>
    (require("./console-demo.tsx") as typeof import("./console-demo.tsx"))
      .ConsoleDemo,
  () => import("./console-demo.tsx").then((m) => m.ConsoleDemo),
);
export const ChangeMap = island(
  () => (require("./demos.tsx") as typeof import("./demos.tsx")).ChangeMap,
  () => import("./demos.tsx").then((m) => m.ChangeMap),
);
export const Session = island(
  () => (require("./demos.tsx") as typeof import("./demos.tsx")).Session,
  () => import("./demos.tsx").then((m) => m.Session),
);
export const Proof = island(
  () => (require("./demos.tsx") as typeof import("./demos.tsx")).Proof,
  () => import("./demos.tsx").then((m) => m.Proof),
);
export const ReplayPlayer = island(
  () =>
    (require("./replay-player.tsx") as typeof import("./replay-player.tsx"))
      .ReplayPlayer,
  () => import("./replay-player.tsx").then((m) => m.ReplayPlayer),
);
