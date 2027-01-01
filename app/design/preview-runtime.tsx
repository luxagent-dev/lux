"use client";

import { useEffect, useState } from "react";
import { Dashboard } from "../../web/app.tsx";
import DialogExample from "../../web/dialog/dialog.example.tsx";
import { installDemo } from "../demo/demo-intercept.ts";
import { readSelection } from "./screens.ts";
import { prepareSample } from "./sample.ts";
import { applyColorScheme } from "../../web/color-scheme.ts";
import { THEME_CHANGE_EVENT } from "../../web/theme-script.ts";
import "@cloudflare/kumo/styles/standalone";
import "../../web/workspace.css";

const examples = { dialog: DialogExample };
const selection = readSelection(location.search);
document.documentElement.dataset.designState = selection.state;
let remount = () => {};
installDemo(() => remount(), {
  configure: (db) => {
    if (selection.screen) prepareSample(db, selection.screen, selection.state);
  },
  state: selection.state,
});

// Preparing -> ready after the registered actions and content settle; any
// setup failure or timeout -> failed. Reset creates a fresh frame and attempt.
export default function DesignPreview() {
  const [key, setKey] = useState(0);
  const [failure, setFailure] = useState("");
  remount = () => setKey((value) => value + 1);
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.origin !== location.origin || event.source !== window.parent)
        return;
      const data = event.data as { type?: string; mode?: string } | null;
      if (
        data?.type === "lux-design-theme" &&
        (data.mode === "light" || data.mode === "dark")
      )
        applyColorScheme(data.mode);
    };
    const changed = (event: Event) => {
      const preference = (event as CustomEvent<{ preference?: string }>).detail
        ?.preference;
      if (
        window.parent !== window &&
        (preference === "light" ||
          preference === "dark" ||
          preference === "system")
      )
        window.parent.postMessage(
          {
            type: "lux-design-theme-choice",
            screen: selection.screen?.id,
            preference,
          },
          location.origin,
        );
    };
    window.addEventListener("message", receive);
    window.addEventListener(THEME_CHANGE_EVENT, changed);
    return () => {
      window.removeEventListener("message", receive);
      window.removeEventListener(THEME_CHANGE_EVENT, changed);
    };
  }, []);
  useEffect(() => {
    if (!selection.screen) return;
    const screen = selection.screen;
    const steps = screen.steps?.filter(
      ({ media }) => !media || matchMedia(media).matches,
    );
    let step = 0;
    let finished = false;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const visible = (element: Element) => {
      const box = element.getBoundingClientRect();
      return (
        box.width > 0 &&
        box.height > 0 &&
        getComputedStyle(element).visibility !== "hidden" &&
        !element.closest("[inert]")
      );
    };
    const finish = (error?: string) => {
      if (finished) return;
      finished = true;
      observer.disconnect();
      clearTimeout(timeout);
      clearTimeout(settle);
      if (error) setFailure(error);
      else document.documentElement.dataset.designReady = "true";
      window.parent.postMessage(
        {
          type: error ? "lux-design-failed" : "lux-design-ready",
          screen: screen.id,
          error,
        },
        location.origin,
      );
    };
    const advance = () => {
      if (finished) return;
      clearTimeout(settle);
      // The workspace frame is interactive before its data has loaded.
      // Sample actions need the populated controls, not that initial frame.
      if (
        selection.state !== "loading" &&
        selection.state !== "error" &&
        document.querySelector('main[aria-busy="true"]')
      )
        return;
      const action = steps?.[step];
      if (action) {
        const target = [
          ...document.querySelectorAll<HTMLElement>(action.selector),
        ].find(
          (element) =>
            visible(element) &&
            !element.matches(":disabled") &&
            (!action.text ||
              (element.getAttribute("aria-label") ||
                element.textContent?.trim()) === action.text),
        );
        if (target) {
          step += 1;
          target.click();
        }
        return;
      }
      const special =
        selection.state === "loading"
          ? 'main[aria-busy="true"]'
          : selection.state === "error"
            ? 'main[aria-busy="true"] .load-failure'
            : screen.ready;
      const target = [...document.querySelectorAll(special)].find(visible);
      const loading =
        selection.state !== "loading" &&
        selection.state !== "error" &&
        document.querySelector('[aria-busy="true"]');
      if (target && !loading) settle = setTimeout(() => finish(), 250);
    };
    const observer = new MutationObserver(advance);
    const timeout = setTimeout(
      () => finish(`Could not open ${screen.title}. Retry the preview.`),
      15_000,
    );
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
    });
    advance();
    return () => {
      finished = true;
      observer.disconnect();
      clearTimeout(timeout);
      clearTimeout(settle);
    };
  }, []);
  if (!selection.screen)
    return (
      <main>
        <h1>Screen not found</h1>
        <a href="/design">All screens</a>
      </main>
    );
  if (failure)
    return (
      <main data-design-failed>
        <h1>Preview unavailable</h1>
        <p role="alert">{failure}</p>
      </main>
    );
  const Example =
    selection.screen.component && examples[selection.screen.component];
  if (Example)
    return (
      <main className="lux-workspace">
        <div className="page-shell">
          <Example />
        </div>
      </main>
    );
  return <Dashboard key={key} />;
}
