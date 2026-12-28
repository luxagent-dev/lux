"use client";

import {
  lazy,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
} from "react";

/*
 * The demos below the fold. The server renders them in full, so the page is complete without
 * scripts. In the browser that markup is left alone, and the code that makes a demo interactive
 * is only fetched when it is about to scroll into view; the live version then takes its place.
 *
 * Someone who comes from another page has no such markup. The demos then load before the homepage
 * is shown, so nothing on it moves.
 */
const nothing = () => () => {};
/** True while the page the server sent comes alive, and false on a page opened from another one. */
const useServerMarkup = () =>
  useSyncExternalStore(
    nothing,
    () => false,
    () => true,
  );

function island<P extends object>(
  onServer: () => ComponentType<P>,
  load: () => Promise<ComponentType<P>>,
) {
  const Static = typeof window === "undefined" ? onServer() : null;
  const Ready = lazy(() =>
    load().then((component) => ({ default: component })),
  );

  return function Island(props: P) {
    const box = useRef<HTMLDivElement>(null);
    const [Live, setLive] = useState<ComponentType<P> | null>(null);
    const [sent] = useState(useServerMarkup());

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
    if (!sent)
      return (
        <div className="w-full">
          <Ready {...props} />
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
export const Setup = island(
  () => (require("./demos.tsx") as typeof import("./demos.tsx")).Setup,
  () => import("./demos.tsx").then((m) => m.Setup),
);
export const Session = island(
  () => (require("./demos.tsx") as typeof import("./demos.tsx")).Session,
  () => import("./demos.tsx").then((m) => m.Session),
);
export const Proof = island(
  () => (require("./demos.tsx") as typeof import("./demos.tsx")).Proof,
  () => import("./demos.tsx").then((m) => m.Proof),
);
export const WalkthroughPlayer = island(
  () =>
    (
      require("./walkthrough-player.tsx") as typeof import("./walkthrough-player.tsx")
    ).WalkthroughPlayer,
  () => import("./walkthrough-player.tsx").then((m) => m.WalkthroughPlayer),
);
